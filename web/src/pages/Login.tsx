import { remember } from '../session.js';

// Sign-on goes through Medhanta core (D-29): the button sends the browser to core's sign-in page.
// P-12: after an ended session it says so; signing in comes back to the same page.
// D-109: on the phone Entries screen the sign-in comes straight back to it (next=/entries).
export function Login({ ended = false, next }: { ended?: boolean; next?: string }) {
  return (
    <main className="page narrow login">
      <h1><img className="login-logo" src="/brand/lead-logo.svg" alt="Medhanta LEAD" /></h1>
      <p className="muted">Electronic GMP logbooks for equipment, rooms and breakdowns. Sign in with your own Medhanta login.</p>
      <div className="card">
        {ended && <p role="alert">Your session has ended. Sign in again.</p>}
        <a className="button primary" href={next ? `/login?next=${encodeURIComponent(next)}` : '/login'} onClick={remember}>Sign in</a>
      </div>
    </main>
  );
}
