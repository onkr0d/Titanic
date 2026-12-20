import { useEffect, useState } from 'react';
import { GoogleAuthProvider, onAuthStateChanged, signInWithPopup, type User } from 'firebase/auth';
import { Key } from 'extruded/react';
import { Iceberg } from './components/library/Iceberg';
import { Shell } from './components/Shell';
import { auth } from './firebase';

const App = () => {
    const [user, setUser] = useState<User | null>(null);
    const [authReady, setAuthReady] = useState(false);
    const [signInError, setSignInError] = useState('');

    useEffect(() => onAuthStateChanged(auth, (user) => {
        setUser(user);
        setAuthReady(true);
    }), []);

    const signIn = async () => {
        setSignInError('');
        try {
            await signInWithPopup(auth, new GoogleAuthProvider());
        } catch (error: unknown) {
            const { code, message } = error as { code?: string; message?: string };
            if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return;
            // The sign-up blocking function's reason, for accounts that aren't allowed in
            const refused = code === 'auth/internal-error' && message?.match(/HTTP Cloud Function returned an error: (.+)/);
            let reason = '';
            try { reason = refused ? JSON.parse(refused[1]).error?.message ?? '' : ''; } catch { /* not JSON */ }
            setSignInError(reason ? `Couldn't sign in: ${reason}` : "Couldn't sign in with Google. Try again.");
        }
    };

    // a persisted session is restored asynchronously; don't flash the sign-in screen before it lands
    if (!authReady) return null;

    return (
        <>
            {user ? <Shell /> : (
                <main className="flex min-h-dvh flex-col items-center justify-center gap-8 px-6">
                    <h1 className="flex items-center gap-3 text-4xl font-bold tracking-tight"><Iceberg size={52} /> Titanic</h1>
                    <Key onClick={signIn} className="inline-flex min-h-12 items-center gap-3 px-6">
                        <img src="/google-icon-logo-svgrepo-com.svg" alt="" width={20} height={20} />
                        Continue with Google
                    </Key>
                    <p role="alert" className="min-h-6 max-w-sm text-center text-reject">{signInError}</p>
                </main>
            )}
        </>
    );
};

export default App;
