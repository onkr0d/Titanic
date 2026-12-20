import './sentry.ts'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ErrorBoundary } from '@sentry/react'
import { Key } from 'extruded/react'
import './index.css'
import App from './App.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary fallback={
      <main className="flex min-h-dvh flex-col items-center justify-center gap-4 px-6 text-center">
        <h1 className="text-2xl font-bold">Something broke</h1>
        <p className="text-neutral-400">It's been reported. Reloading usually fixes it.</p>
        <Key className="min-h-11" onClick={() => location.reload()}>Reload</Key>
      </main>
    }>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
