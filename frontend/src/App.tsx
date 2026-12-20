import { useEffect, useState } from 'react';
import { GoogleAuthProvider, onAuthStateChanged, signInWithPopup, type User } from 'firebase/auth';
import { Key } from 'extruded/react';
import { Slide, ToastContainer } from 'react-toastify';
import { Iceberg } from './components/library/Iceberg';
import { Shell } from './components/Shell';
import { auth } from './firebase';
import { showToast } from './utils/toast';

const signInWithGoogle = async () => {
    try {
        await signInWithPopup(auth, new GoogleAuthProvider());
    } catch (error: unknown) {
        let errorMessage = "Error signing in with Google";

        const err = error as { code?: string; message?: string };
        if (err.code === 'auth/internal-error' && err.message?.includes('HTTP error 403')) {
            try {
                // Try to parse the error message as JSON
                const errorMatch = err.message.match(/HTTP Cloud Function returned an error: (.+)/);
                if (errorMatch) {
                    const functionError = JSON.parse(errorMatch[1]);
                    if (functionError.error && functionError.error.message) {
                        errorMessage += ": " + functionError.error.message;
                    }
                }
            } catch (e) {
                console.error("Error parsing error message:", e);
            }
        }

        showToast.error(errorMessage, {
            transition: Slide,
        });
    }
};

const App = () => {
    const [user, setUser] = useState<User | null>(null);
    const [authReady, setAuthReady] = useState(false);

    useEffect(() => onAuthStateChanged(auth, (user) => {
        setUser(user);
        setAuthReady(true);
    }), []);

    // a persisted session is restored asynchronously; don't flash the sign-in screen before it lands
    if (!authReady) return null;

    return (
        <>
            <ToastContainer draggablePercent={60} />
            {user ? <Shell /> : (
                <main className="flex min-h-dvh flex-col items-center justify-center gap-8 px-6">
                    <h1 className="flex items-center gap-3 text-4xl font-bold tracking-tight"><Iceberg size={52} /> Titanic</h1>
                    <Key onClick={signInWithGoogle} className="inline-flex min-h-12 items-center gap-3 px-6">
                        <img src="/google-icon-logo-svgrepo-com.svg" alt="" width={20} height={20} />
                        Continue with Google
                    </Key>
                </main>
            )}
        </>
    );
};

export default App;
