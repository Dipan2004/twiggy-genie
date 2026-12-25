import { LogOut, MapPin, ReceiptText, UserRound } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, setCsrf, type Profile } from './api.ts';
import { Auth, Brand } from './Auth.tsx';
import { Chat } from './Chat.tsx';
import { Orders } from './Orders.tsx';
import { ProfileEditor } from './ProfileEditor.tsx';
import { Sheet } from './ui.tsx';

/** Session gate: a reload mints a fresh CSRF token from the cookie; no cookie (or any failure) means the sign-in screen. */
export function App() {
  const [user, setUser] = useState<Profile | null | undefined>(undefined);
  const [editing, setEditing] = useState(false);
  const [showOrders, setShowOrders] = useState(false);
  useEffect(() => {
    (async () => {
      try {
        setCsrf((await api<{ csrf_token: string }>('POST', '/api/auth/csrf')).csrf_token);
        setUser((await api<{ user: Profile }>('GET', '/api/profile')).user);
      } catch {
        setUser(null);
      }
    })();
  }, []);

  /** the chat saved an allergy or a diet to the profile: the form must not open with the old one and save it back */
  const reload = () =>
    void api<{ user: Profile }>('GET', '/api/profile').then(
      (r) => setUser(r.user),
      () => undefined,
    );

  if (user === undefined)
    return (
      <p className="center" role="status">
        Loading
      </p>
    );
  if (!user)
    return (
      <Auth
        onDone={(u, csrf) => {
          setCsrf(csrf);
          setUser(u);
        }}
      />
    );
  return (
    <div className="app">
      <header className="top">
        <Brand />
        <p className="address" title={user.delivery_address ?? ''}>
          <MapPin size={16} strokeWidth={1.5} aria-hidden />
          <span className="sr-only">Delivering to </span>
          <span className="address-text">{user.delivery_address}</span>
        </p>
        <nav className="actions" aria-label="Account">
          <button
            type="button"
            className="btn quiet"
            onClick={() => setShowOrders(true)}
            aria-label="Orders"
          >
            <ReceiptText size={18} strokeWidth={1.5} aria-hidden />
            <span className="label">Orders</span>
          </button>
          <button
            type="button"
            className="btn quiet"
            onClick={() => setEditing(true)}
            aria-label="Profile"
          >
            <UserRound size={18} strokeWidth={1.5} aria-hidden />
            <span className="label">Profile</span>
          </button>
          <button
            type="button"
            className="btn quiet"
            aria-label="Sign out"
            onClick={async () => {
              await api('POST', '/api/auth/logout').catch(() => undefined);
              setUser(null);
            }}
          >
            <LogOut size={18} strokeWidth={1.5} aria-hidden />
            <span className="label">Sign out</span>
          </button>
        </nav>
      </header>
      <Chat user={user} onProfileSaved={reload} />
      {showOrders && (
        <Sheet title="Your orders" onClose={() => setShowOrders(false)}>
          <Orders />
        </Sheet>
      )}
      {editing && (
        <Sheet title="Your profile" onClose={() => setEditing(false)}>
          <ProfileEditor
            user={user}
            onSaved={(u) => {
              setUser(u);
              setEditing(false);
            }}
          />
        </Sheet>
      )}
    </div>
  );
}
