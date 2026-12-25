import functools
import json
import logging
import os
import random
import re
import shutil
import subprocess
import tempfile
import time

import ffmpeg
import firebase_admin
import requests
import rq
from firebase_admin import credentials
from requests_toolbelt import MultipartEncoder, MultipartEncoderMonitor

import playback
from fileutils import remove_quietly
from jobs import metrics, thumbnail
from jobs.shareable import _X265_PARAMS, build_shareable_copy, fits_target

# Logging configuration note:
# - When imported by app.py, this module's basicConfig runs first; app.py's later
#   basicConfig call is therefore a no-op.
# - When used by standalone workers, worker.py configures logging (via basicConfig)
#   before RQ imports this module, so this module's basicConfig is usually a no-op.
_is_dev = os.environ.get("IS_DEV", "false").lower() == "true"
logging.basicConfig(
    level=logging.DEBUG if _is_dev else logging.INFO,
    format="%(asctime)s - %(process)d - %(name)s - %(levelname)s - %(message)s",
)

logger = logging.getLogger(__name__)

# Bookkeeping runs on every job before any real work; bound it like the metrics write.
_PROBE_TIMEOUT_SECONDS = 30

# Named so the recorded metrics and the encoder cannot drift apart.
_ENCODE_CODEC = "libx265"
_ENCODE_CRF = 22
_ENCODE_PRESET = "medium"
_ENCODE_PARAMS = {
    "codec": _ENCODE_CODEC,
    "crf": _ENCODE_CRF,
    "preset": _ENCODE_PRESET,
}

_MP4_AUDIO = {"aac", "ac3", "alac", "eac3", "flac", "mp3", "opus"}


def initialize_firebase():
    """
    Initialize Firebase Admin SDK if not already initialized.
    This is needed because RQ workers run in separate processes.
    In dev/CI without credentials we warn and continue; in production we fail hard.
    """
    try:
        # Check if Firebase is already initialized
        firebase_admin.get_app()
        logger.debug("Firebase app already initialized")
    except ValueError:
        # Firebase not initialized, so initialize it
        logger.debug("Initializing Firebase app for job worker")

        # Get credentials path from environment or use default
        cred_path = os.environ.get(
            "GOOGLE_APPLICATION_CREDENTIALS",
            os.path.join(
                os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                "admin-sdk-cred.json",
            ),
        )

        if not os.path.exists(cred_path):
            if _is_dev:
                logger.warning(
                    "Firebase credentials not found at %s — running without Firebase (dev/CI mode)",
                    cred_path,
                )
                return
            raise FileNotFoundError(f"Firebase credentials file not found: {cred_path}")

        cred = credentials.Certificate(cred_path)
        firebase_admin.initialize_app(cred)
        logger.debug("Firebase app initialized successfully")


def get_video_codec(input_file: str) -> str:
    """
    Get the video codec of a video file using ffprobe.
    Returns the codec name (e.g., 'h264', 'hevc', 'h265').
    """
    try:
        # Use ffprobe to get video stream information
        cmd = [
            "ffprobe",
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_streams",
            "-select_streams",
            "v:0",  # Only video streams
            input_file,
        ]

        result = subprocess.run(cmd, capture_output=True, text=True, check=True)
        data = json.loads(result.stdout)

        if data["streams"]:
            codec_name = data["streams"][0]["codec_name"].lower()
            logger.debug(f"Detected video codec: {codec_name}")
            return codec_name
        else:
            logger.warning(f"No video streams found in {input_file}")
            return None

    except subprocess.CalledProcessError as e:
        logger.error(f"ffprobe failed for {input_file}: {e}")
        return None
    except json.JSONDecodeError as e:
        logger.error(f"Failed to parse ffprobe output: {e}")
        return None
    except Exception as e:
        logger.error(f"Unexpected error getting codec for {input_file}: {e}")
        return None


def _maybe_build_shareable(
    encode_source, delivered_file, target_size_mb, dest_dir, output_basename=None
):
    """Best-effort extra copy; skipped when the delivered file already fits."""
    if fits_target(delivered_file, target_size_mb):
        logger.info(
            "Output already fits %sMB target; skipping shareable copy", target_size_mb
        )
        return None
    try:
        return build_shareable_copy(
            encode_source, target_size_mb, dest_dir, output_basename
        )
    except Exception:
        logger.exception("Shareable copy failed; delivering full-quality only")
        return None


def _deliver(output_file, shareable_file, keep_full_quality):
    """Shareable-only delivers the capped copy alone, under the original name."""
    if shareable_file and not keep_full_quality:
        os.replace(shareable_file, output_file)
        return [output_file]
    return [output_file, shareable_file] if shareable_file else [output_file]


def get_audio_streams(input_file: str) -> list:
    """
    Get all audio streams in a video file using ffprobe.
    Returns a list of audio stream information.
    """
    try:
        cmd = [
            "ffprobe",
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_streams",
            "-select_streams",
            "a",  # All audio streams
            input_file,
        ]

        result = subprocess.run(cmd, capture_output=True, text=True, check=True)
        data = json.loads(result.stdout)

        audio_streams = data.get("streams", [])
        logger.debug(f"Detected {len(audio_streams)} audio stream(s)")
        return audio_streams

    except subprocess.CalledProcessError as e:
        logger.error(f"ffprobe failed for {input_file}: {e}")
        return []
    except json.JSONDecodeError as e:
        logger.error(f"Failed to parse ffprobe output: {e}")
        return []
    except Exception as e:
        logger.error(f"Unexpected error getting audio streams for {input_file}: {e}")
        return []


def process_audio_with_rnnoise(input_file: str, output_file: str) -> str | None:
    """Put a mix of the system and mic tracks first, so players that only play
    the default track include the mic. None if there was nothing to mix or it failed.
    """
    try:
        # We expect exactly two inputs from NVIDIA Instant Replay: 0:a:0 system, 0:a:1 mic.
        if len(get_audio_streams(input_file) or []) < 2:
            logger.warning("Fewer than 2 audio streams; skipping audio mixing")
            return None

        attempts = [("mic", "")]
        if os.environ.get("ENABLE_RNNOISE", "false").lower() == "true":
            rnnoise_model = "/app/models/rnnoise-model.rnnn"
            if os.path.exists(rnnoise_model):
                attempts.insert(0, ("denoised mic", f"arnndn=m={rnnoise_model},"))
            else:
                logger.warning("RNNoise model not found at %s; using raw mic", rnnoise_model)
    except Exception:
        logger.exception("Audio processing couldn't start")
        return None

    # A noisy mic beats a missing one, so noise removal failing isn't the end.
    for mic_description, mic_filter in attempts:
        try:
            _mix_audio(input_file, output_file, mic_filter, mic_description)
            logger.info("Audio processing complete: %s", output_file)
            return output_file
        except Exception as e:
            stderr = getattr(e, "stderr", None) or str(e)
            logger.error(
                "Audio mix with %s failed (exit %s)",
                mic_description,
                getattr(e, "returncode", None),
                extra={"stderr": stderr[-2000:], "input_file": os.path.basename(input_file)},
            )
            remove_quietly(output_file)
    return None


def _mix_audio(input_file: str, output_file: str, mic_filter: str, mic_description: str):
    """
    Build a new DEFAULT mix from system (0:a:0) + mic (0:a:1, through mic_filter),
    run EBU R128 (loudnorm) TWO-PASS on the mixed track,
    and keep both originals untouched. Video is copied. Raises if ffmpeg fails.
    """
    mic_filter += "aformat=channel_layouts=stereo"

    # ---- Pass 0: create a temp file with the MIX ONLY (to measure loudness) ----
    # We'll generate the mixed track (system + denoised mic) to a temporary AAC file (no originals yet)
    mix_wav = os.path.join(tempfile.gettempdir(), "titanic_mix_for_measure.wav")

    # Filter graph: denoise mic -> mix with system
    filter_complex = (
        f"[0:a:1]{mic_filter}[mic];"
        f"[0:a:0][mic]amix=inputs=2:duration=longest:normalize=0,aformat=channel_layouts=stereo[a_mix]"  # keep headroom; no auto 1/n scaling
    )

    cmd_mix = [
        "ffmpeg",
        "-y",
        "-i",
        input_file,
        "-filter_complex",
        filter_complex,
        "-map",
        "[a_mix]",
        "-c:a",
        "pcm_s16le",  # PCM for accurate measurement
        mix_wav,
    ]
    logger.debug("FFmpeg (build mix for measurement): %s", " ".join(cmd_mix))
    subprocess.run(cmd_mix, capture_output=True, text=True, check=True)

    # ---- Pass 1 (measure): EBU R128 on the mixed track (no output media, print JSON) ----
    # Typical streaming targets: I=-16, TP=-1.5, LRA=11 (tweak to taste).
    # We measure first to get accurate correction values.
    measure_cmd = [
        "ffmpeg",
        "-hide_banner",
        "-nostats",
        "-i",
        mix_wav,
        "-af",
        "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json",
        "-f",
        "null",
        "-",  # no file written; stats to stderr
    ]
    logger.debug("FFmpeg (loudnorm measure): %s", " ".join(measure_cmd))
    measure_run = subprocess.run(
        measure_cmd, capture_output=True, text=True, check=True
    )
    remove_quietly(mix_wav)
    # loudnorm stats print to stderr; parse JSON block:
    stderr_output = measure_run.stderr
    logger.debug(
        "FFmpeg loudnorm stderr length: %d chars",
        len(stderr_output) if stderr_output else 0,
    )

    # Find JSON block containing loudnorm measurements
    # The JSON has keys like input_i, input_tp, etc. - find the block containing these
    json_match = None
    for m in re.finditer(r"\{[^{}]+\}", stderr_output):
        candidate = m.group(0)
        if '"input_i"' in candidate and '"input_tp"' in candidate:
            json_match = candidate
            break

    if not json_match:
        raise RuntimeError(f"No loudnorm measurement in: {(stderr_output or '')[-1000:]}")

    logger.debug("Found loudnorm JSON: %s", json_match[:200])
    stats = json.loads(json_match)

    # ---- Pass 2 (apply): rebuild full file with 3 tracks, loudnorm on the MIX ONLY ----
    # We’ll redo the mix and apply loudnorm with measured_* values,
    # then include raw system & raw mic as separate tracks.
    # Keep video copied, set dispositions & metadata.
    ln = (
        f"loudnorm=I=-16:TP=-1.5:LRA=11:"
        f"measured_I={stats['input_i']}:measured_TP={stats['input_tp']}:"
        f"measured_LRA={stats['input_lra']}:measured_thresh={stats['input_thresh']}:"
        f"offset={stats['target_offset']}:linear=true:print_format=summary"
    )

    filter_complex_full = (
        f"[0:a:1]{mic_filter}[mic];"
        f"[0:a:0][mic]amix=inputs=2:duration=longest:normalize=0,aformat=channel_layouts=stereo[a_mix_raw];"
        f"[a_mix_raw]{ln}[a_mix]"
    )

    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        input_file,
        "-filter_complex",
        filter_complex_full,
        # Video passthrough
        "-map",
        "0:v:0",
        "-c:v",
        "copy",
        # 1) NEW default loudness-normalized mixed track
        "-map",
        "[a_mix]",
        "-c:a:0",
        "aac",
        "-b:a:0",
        "256k",
        "-metadata:s:a:0",
        f"title=Default mix (system + {mic_description}, EBU R128)",
        "-metadata:s:a:0",
        "language=eng",
        "-disposition:a:0",
        "default",
        # 2) System only (raw) — optional map (won't fail if absent)
        "-map",
        "0:a:0?",
        "-c:a:1",
        "copy",
        "-metadata:s:a:1",
        "title=System only (raw)",
        "-metadata:s:a:1",
        "language=eng",
        "-disposition:a:1",
        "0",
        # 3) Mic only (raw)
        "-map",
        "0:a:1?",
        "-c:a:2",
        "copy",
        "-metadata:s:a:2",
        "title=Mic only (raw)",
        "-metadata:s:a:2",
        "language=eng",
        "-disposition:a:2",
        "0",
        "-movflags",
        "+faststart",
        output_file,
    ]

    logger.debug("FFmpeg (final build w/ loudnorm): %s", " ".join(cmd))
    subprocess.run(cmd, capture_output=True, text=True, check=True)


def is_h265_video(input_file: str, codec: str | None = None) -> bool:
    """
    Check if a video file is already encoded in H.265/HEVC.
    Returns True if the video is H.265, False otherwise.
    Pass `codec` to reuse an existing probe instead of running another ffprobe.
    """
    codec = codec or get_video_codec(input_file)
    if codec:
        # H.265 can be referred to as 'hevc', 'h265', or 'h.265'
        return codec in ["hevc", "h265", "h.265"]
    return False


def _fits_mp4(probe: dict) -> bool:
    """Whether an MP4 can hold every track. Styled subtitles, for one, would be lost."""
    streams = probe.get("streams", [])
    audio = {s.get("codec_name") for s in streams if s.get("codec_type") == "audio"}
    others = [s.get("codec_type") for s in streams if s.get("codec_type") != "audio"]
    return others == ["video"] and audio <= _MP4_AUDIO


def _move_unencoded(source_file: str, output_file: str) -> str:
    """Put a finished video at `output_file`, repackaging it if the format changes.

    Returns where it ended up: a clip that can't be repackaged keeps its format.
    """
    source_ext = os.path.splitext(source_file)[1]
    stem, output_ext = os.path.splitext(output_file)
    if source_ext != output_ext:
        try:
            subprocess.run(
                [
                    "ffmpeg", "-y", "-i", source_file, "-map", "0", "-c", "copy",
                    "-tag:v", "hvc1", "-movflags", "+faststart", output_file,
                ],
                capture_output=True, text=True, check=True,
            )  # fmt: skip
            os.remove(source_file)
            return output_file
        except subprocess.CalledProcessError as e:
            logger.error("Repackaging failed", extra={"stderr": (e.stderr or "")[-2000:]})
            remove_quietly(output_file)
            output_file = stem + source_ext
    shutil.move(source_file, output_file)
    return output_file


def _encode_full_quality(source_file: str, output_file: str) -> None:
    """CRF-22 HEVC transcode with an ffmpeg-python fallback; raises if both fail."""
    try:
        # Probe number of audio streams for disposition logic
        audio_streams = get_audio_streams(source_file)
        num_audio_streams = len(audio_streams)
        logger.debug(f"Source file has {num_audio_streams} audio stream(s)")

        cmd = [
            "ffmpeg",
            "-y",
            "-i",
            source_file,
            # keep everything (video + all audio + any subs) in order
            "-map",
            "0",
            # video re-encode
            "-c:v",
            _ENCODE_CODEC,
            "-crf",
            str(_ENCODE_CRF),
            "-preset",
            _ENCODE_PRESET,
            # force pools
            "-x265-params",
            _X265_PARAMS,
            "-tag:v",
            "hvc1",
            # copy audio/subs as-is
            "-c:a",
            "copy",
            "-c:s",
            "copy",
            "-movflags",
            "+faststart",
            "-map_metadata",
            "0",
        ]

        # Make the first audio track default (this is our loudnorm'd mix)
        if num_audio_streams >= 1:
            cmd += ["-disposition:a:0", "default"]
        # Clear others if present
        if num_audio_streams >= 2:
            cmd += ["-disposition:a:1", "0"]
        if num_audio_streams >= 3:
            cmd += ["-disposition:a:2", "0"]

        cmd += [output_file]

        logger.debug("FFmpeg (HEVC transcode): %s", " ".join(cmd))
        subprocess.run(cmd, capture_output=True, text=True, check=True)
        logger.debug(f"Video compression completed: {output_file}")

    except subprocess.CalledProcessError as e:
        logger.error("Video compression failed: %s", e)
        logger.error("FFmpeg stderr: %s", e.stderr)
        # Fallback with ffmpeg-python
        out_opts = {"c:a": "copy", "map": "0", "x265-params": _X265_PARAMS}
        ffmpeg.input(source_file).output(
            output_file,
            vcodec=_ENCODE_CODEC,
            crf=_ENCODE_CRF,
            preset=_ENCODE_PRESET,
            **out_opts,
            vtag="hvc1",
            movflags="+faststart",
            map_metadata=0,
        ).run()


def _probe_quietly(input_file: str) -> dict:
    """ffprobe the source for metrics only; never raise, never stall the job.

    Shelled out rather than via ffmpeg.probe, whose kwargs become ffprobe CLI
    flags — a `timeout=` there turns into ffprobe's network-protocol option and
    bounds nothing, while its own `communicate()` has no timeout at all.
    """
    cmd = [
        "ffprobe",
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        input_file,
    ]
    try:
        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            check=True,
            timeout=_PROBE_TIMEOUT_SECONDS,
        )
        return json.loads(result.stdout)
    except Exception:
        logger.debug("Metrics probe failed for %s", input_file, exc_info=True)
        return {}


def _uploader_email() -> str | None:
    """The uploader, from this job's RQ meta.

    None outside a worker, and for jobs queued before the meta existed.
    """
    current = rq.get_current_job()
    return current.meta.get("uploader_email") if current else None


@metrics.never_raises
def _remember_metrics_doc(rec):
    """Lets the delivery job link the saved clips to this transcode."""
    current = rq.get_current_job()
    if current:
        current.meta["metrics_doc"] = rec.doc_id
        current.save_meta()


def compress_video(
    input_file: str,
    target_size_mb: float | None = None,
    keep_full_quality: bool = True,
) -> list[str]:
    """Run the transcode pipeline, recording metrics around it best-effort.

    Split from `_compress_video` purely so every exit — including the two raise
    paths inside — is recorded in one place instead of at each return.
    """
    rec = metrics.JobRecord(
        input_file,
        probe=_probe_quietly(input_file),
        target_size_mb=target_size_mb,
        uploader_email=_uploader_email(),
    )
    _remember_metrics_doc(rec)
    try:
        return _compress_video(input_file, target_size_mb, keep_full_quality, rec)
    except Exception as exc:
        rec.fail(exc)
        raise


def _compress_video(
    input_file: str,
    target_size_mb: float | None,
    keep_full_quality: bool,
    rec: metrics.JobRecord,
) -> list[str]:
    filename = os.path.basename(input_file)

    temp_audio_processed = os.path.join(
        os.path.dirname(input_file), f"audio_processed_{filename}"
    )
    audio_processed_file = process_audio_with_rnnoise(input_file, temp_audio_processed)
    source_file = audio_processed_file if audio_processed_file else input_file

    # iPhones can't play MKV.
    stem, ext = os.path.splitext(filename)
    if ext.lower() == ".mkv" and _fits_mp4(_probe_quietly(source_file)):
        filename = f"{stem}.mp4"
    output_file = os.path.join(
        os.path.dirname(os.path.dirname(input_file)), "compressed", filename
    )
    logger.debug(f"Starting compression check: {input_file} -> {output_file}")

    # Shareable-only: skip the full-quality encode; an already-fitting source
    # falls through to the normal pipeline instead.
    if (
        target_size_mb
        and not keep_full_quality
        and not fits_target(source_file, target_size_mb)
    ):
        try:
            # Sole artifact, so not best-effort: failure fails the job.
            build_shareable_copy(
                source_file,
                target_size_mb,
                os.path.dirname(output_file),
                filename,
                dest_file=output_file,
                preserve_streams=True,
            )
        finally:
            if audio_processed_file and source_file != input_file:
                remove_quietly(source_file)
        remove_quietly(input_file)
        logger.info(f"Video processing complete: {filename}")
        # Size-targeted encode, not codec savings — excluded from the ratio.
        rec.finish(metrics.STATUS_SHAREABLE_ONLY, shareable_output=output_file)
        return [output_file]

    # rnnoise copies the video stream, but it writes a new file, so only trust the
    # metrics probe's codec when nothing has been rewritten since.
    if is_h265_video(source_file, rec.source_codec if source_file == input_file else None):
        logger.info("Video is already H.265, skipping full-quality re-encode")
        output_file = _move_unencoded(source_file, output_file)
        try:
            if audio_processed_file and input_file != source_file:
                os.remove(input_file)
        except FileNotFoundError:
            pass
        # A size target still re-encodes, so log "complete" only after the shareable copy.
        shareable = (
            _maybe_build_shareable(
                output_file, output_file, target_size_mb, os.path.dirname(output_file)
            )
            if target_size_mb
            else None
        )
        logger.info(f"Video processing complete: {filename}")
        # No re-encode happened, so there is no saving to attribute here.
        rec.finish(
            metrics.STATUS_SKIPPED_ALREADY_HEVC,
            full_output=output_file,
            shareable_output=shareable,
        )
        return _deliver(output_file, shareable, keep_full_quality)

    encode_started = time.monotonic()
    try:
        _encode_full_quality(source_file, output_file)
        encode_seconds = time.monotonic() - encode_started
    except Exception:
        # Primary and fallback transcode both failed — drop the partial/corrupt
        # output so it doesn't pile up in compressed/, then re-raise to fail the job.
        # Keep input_file (the original upload): there's no automatic retry and the
        # dependent upload won't run, so deleting it here would permanently lose the
        # user's video. Leaving it allows a manual/re-enqueued reprocess.
        remove_quietly(output_file)
        raise
    else:
        shareable_file = None
        if target_size_mb and not keep_full_quality:
            if not fits_target(output_file, target_size_mb):
                try:
                    # Sole artifact, so not best-effort: failure fails the job.
                    shareable_file = build_shareable_copy(
                        source_file,
                        target_size_mb,
                        os.path.dirname(output_file),
                        filename,
                        preserve_streams=True,
                    )
                except Exception:
                    # Drop the oversized full encode; keep input_file for reprocessing.
                    remove_quietly(output_file)
                    raise
        elif target_size_mb:
            # Extra copy encodes from the pre-transcode source for best quality.
            shareable_file = _maybe_build_shareable(
                source_file, output_file, target_size_mb, os.path.dirname(output_file), filename
            )
        logger.info(f"Video processing complete: {filename}")
        # Success — the compressed output is in place, so the original upload is no
        # longer needed. Remove it so orphaned files can't accumulate and fill the disk.
        remove_quietly(input_file)
        # Recorded before _deliver, which may move the capped copy onto
        # output_file and leave only one of the two paths readable. When the
        # capped copy becomes the sole deliverable, what shipped is size-targeted
        # rather than a codec saving, so it must not count as a transcode.
        capped_only = bool(shareable_file) and not keep_full_quality
        rec.finish(
            metrics.STATUS_SHAREABLE_ONLY if capped_only else metrics.STATUS_TRANSCODED,
            full_output=None if capped_only else output_file,
            shareable_output=shareable_file,
            transcode_seconds=encode_seconds,
            encode_params=_ENCODE_PARAMS,
        )
    finally:
        # The audio-processed temp is regenerable scratch derived from input_file;
        # always clean it up, on success or failure.
        if audio_processed_file and source_file != input_file:
            remove_quietly(source_file)

    return _deliver(output_file, shareable_file, keep_full_quality)


def retry_with_exponential_backoff(
    max_retries=5, base_delay=1.0, max_delay=60.0, backoff_factor=2.0, jitter=True
):
    """
    Decorator that implements exponential backoff retry logic.

    Args:
        max_retries: Maximum number of retry attempts
        base_delay: Initial delay in seconds
        max_delay: Maximum delay between retries
        backoff_factor: Factor by which delay increases each retry
        jitter: Whether to add random jitter to delay
    """

    def decorator(func):
        @functools.wraps(func)
        def wrapper(*args, **kwargs):
            last_exception = None

            for attempt in range(max_retries + 1):
                try:
                    return func(*args, **kwargs)
                except (
                    requests.exceptions.ConnectionError,
                    requests.exceptions.Timeout,
                    requests.exceptions.RequestException,
                ) as e:
                    last_exception = e

                    # Check if this is a server error (5xx) that should be retried
                    if hasattr(e, "response") and e.response is not None:
                        if 500 <= e.response.status_code < 600:
                            should_retry = True
                        else:
                            # Don't retry client errors (4xx)
                            logger.error(
                                f"Client error, not retrying: {e.response.status_code}"
                            )
                            raise e
                    else:
                        should_retry = True

                    if attempt == max_retries or not should_retry:
                        logger.warning(
                            f"Final attempt failed after {max_retries} retries: {str(e)}"
                        )
                        raise e

                    # Calculate delay with exponential backoff
                    delay = min(base_delay * (backoff_factor**attempt), max_delay)

                    # Add jitter to avoid thundering herd
                    if jitter:
                        delay = delay * (0.5 + random.random() * 0.5)

                    logger.warning(
                        f"Attempt {attempt + 1}/{max_retries + 1} failed: {str(e)}. Retrying in {delay:.2f}s"
                    )
                    time.sleep(delay)

            # This should never be reached, but just in case
            raise last_exception

        return wrapper

    return decorator


_SECURETOKEN_URL = "https://securetoken.googleapis.com/v1/token"


def _id_token_from_refresh(refresh_token: str, api_key: str) -> str:
    resp = requests.post(
        _SECURETOKEN_URL,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        params={"key": api_key},
        data={"grant_type": "refresh_token", "refresh_token": refresh_token},
        timeout=10,
    )
    # HTTPError's message includes ?key=<api_key>, which would reach logs and Sentry
    redacted = None
    try:
        resp.raise_for_status()
    except requests.HTTPError:
        # retry decorator reads e.response.status_code
        redacted = requests.HTTPError(
            f"{resp.status_code} {resp.reason} for url: {_SECURETOKEN_URL} (key redacted)",
            response=resp,
        )
    if redacted is not None:
        # outside the except block so __context__ can't carry the unredacted URL
        raise redacted
    return resp.json()["id_token"]


def generate_fresh_auth_headers(job_meta):
    api_key = os.environ["FIREBASE_API_KEY"]
    refresh_token = job_meta.get("refresh_token")
    if not refresh_token:
        raise RuntimeError("Missing refresh_token in job meta")
    id_token = _id_token_from_refresh(refresh_token, api_key)
    return {"Authorization": f"Bearer {id_token}"}


@retry_with_exponential_backoff(max_retries=5, base_delay=1.0, max_delay=30.0)
def _send_video_to_umbrel(compressed_file, job):
    """Stream the file to the Umbrel server. Retried on transient network errors.

    Returns the path it was saved under, or None from an Umbrel app that predates it.
    """
    # Get Umbrel server URL from environment
    umbrel_url = os.environ.get("UMBREL_SERVER_URL", "http://umbrel:3029")

    # Upload to Umbrel server with automatic retry on failure
    logger.debug(f"Uploading video to Umbrel: {compressed_file}")

    # Generate fresh authentication headers to avoid token expiration
    user_uid = job.meta.get("user_uid")

    if not user_uid:
        logger.error("No user UID found in job metadata")
        raise ValueError("No user UID found in job metadata")

    logger.debug(f"Generating fresh auth headers for user: {user_uid}")

    auth_headers = generate_fresh_auth_headers(job.meta)

    # Extract folder from metadata if present
    folder = job.meta.get("X-Folder", None)
    safe_meta = {k: v for k, v in job.meta.items() if k not in ("refresh_token",)}
    logger.debug(f"Job meta: {safe_meta}")
    logger.debug(f"Extracted folder from metadata: {folder}")

    # Build the multipart form data manually to avoid memory issues
    # For large files, we need to stream the upload instead of loading into memory
    # Keep file open throughout the entire upload process
    file_handle = None
    try:
        file_handle = open(compressed_file, "rb")
        fields = {}
        jpeg = thumbnail.build_quietly(compressed_file)
        if jpeg:
            fields["thumbnail"] = ("thumbnail.jpg", jpeg, "image/jpeg")
        fields["file"] = (os.path.basename(compressed_file), file_handle, "video/mp4")

        if folder:
            fields["folder"] = folder
            logger.debug(f"Uploading to folder: {folder}")
        else:
            logger.debug("No folder found in job metadata")

        # Create multipart encoder for streaming upload
        encoder = MultipartEncoder(fields=fields)

        # Monitor upload progress
        total_size = encoder.len
        logger.debug(f"Total upload size: {total_size / (1024 * 1024 * 1024):.2f} GB")

        # Only log progress when we cross a new 10% threshold to avoid spamming logs
        last_logged_percent = {"value": -1}

        def monitor_callback(monitor):
            progress = (monitor.bytes_read / total_size) * 100
            current_percent = int(progress // 10) * 10  # 0, 10, 20, ..., 100
            if current_percent != last_logged_percent["value"]:
                last_logged_percent["value"] = current_percent
                logger.debug(
                    f"Upload progress: {progress:.1f}% ({monitor.bytes_read / (1024 * 1024):.1f} MB / {total_size / (1024 * 1024):.1f} MB)"
                )

        monitor = MultipartEncoderMonitor(encoder, monitor_callback)

        auth_headers["Content-Type"] = monitor.content_type
        logger.debug("Uploading with fresh headers (Authorization, Content-Type)")

        upload_umbrel_url = umbrel_url + "/api/upload"

        # Increase timeout significantly for large files
        # For a 5GB file at 10MB/s, we need ~500 seconds, so use 1 hour to be safe
        timeout = (10, 3600)  # connect, read
        logger.debug(f"Using timeout of {timeout} seconds for upload")

        response = requests.post(
            upload_umbrel_url, data=monitor, headers=auth_headers, timeout=timeout
        )
        response.raise_for_status()

        response_data = response.json()
        logger.debug(f"Umbrel upload response: {response_data}")

        logger.debug(f"Successfully uploaded video to Umbrel: {compressed_file}")
        logger.info(f"Video uploaded to Umbrel: {os.path.basename(compressed_file)}")
        return response_data.get("path")
    finally:
        if file_handle is not None:
            file_handle.close()
            logger.debug("Upload file handle closed")


def _files_to_upload(job, input_file):
    # A retry can outlive the ffmpeg job's result, so the first run saves the list.
    if "pending_files" in job.meta:
        return job.meta["pending_files"]

    result = None
    try:
        if job.dependency:
            result = job.dependency.return_value(
                True
            )  # Get the result from the ffmpeg job
            job.meta["metrics_doc"] = job.dependency.meta.get("metrics_doc")
            logger.debug(f"Got file(s) from dependency job: {result}")
    except Exception:
        logger.warning(
            "Dependency job no longer exists in Redis, falling back to input_file"
        )

    if not result and input_file:
        result = input_file
        logger.debug(f"Using input file directly: {result}")
    elif not result:
        logger.error("No file provided - neither from dependency nor input parameter")
        raise ValueError("No file provided for upload")

    # compress_video returns [full_quality] or [full_quality, shareable]; the
    # full-quality copy is first so it lands even if the shareable one later fails.
    # A bare str is back-compat: the input_file fallback above, or results from
    # jobs enqueued before the list return shape.
    files = [result] if isinstance(result, str) else list(result)
    job.meta["pending_files"] = files
    job.save_meta()
    return files


def upload_video_to_umbrel(input_file=None):
    """Deliver the job's files, deleting each local copy only once Umbrel has it.

    A failure raises so RQ reschedules the job (see UPLOAD_RETRY in app.py).
    """
    job = rq.get_current_job()
    files = _files_to_upload(job, input_file)

    try:
        for f in list(files):
            if not os.path.exists(f):
                raise FileNotFoundError(f"File not found: {f}")
            logger.debug(f"Starting upload to Umbrel for file: {f}")
            saved_path = _send_video_to_umbrel(f, job)
            # Saved before the delete, so a crash in between can't fail the retry.
            files.remove(f)
            job.save_meta()
            remove_quietly(f)
            if saved_path:
                metrics.record_clip(job.meta.get("metrics_doc"), playback.clip_id(saved_path))
    except Exception as e:
        logger.warning(
            f"Upload to Umbrel failed, keeping {files}, "
            f"{job.retries_left or 0} retries left: {e}"
        )
        raise
