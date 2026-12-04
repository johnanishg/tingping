import { useState, type FormEvent } from 'react';
import { TingPingProvider, useTingPing, type NotificationFrame } from '@tingping/web';

const SERVER_URL = import.meta.env.VITE_TINGPING_URL ?? 'http://localhost:8000/tingping';
const USER_KEY = 'tingping-example:user';

export function App() {
  const [user, setUser] = useState<string | null>(() => localStorage.getItem(USER_KEY));
  const [opened, setOpened] = useState<NotificationFrame | null>(null);

  const login = (name: string) => {
    localStorage.setItem(USER_KEY, name);
    setUser(name);
  };
  const logout = () => {
    localStorage.removeItem(USER_KEY);
    setUser(null);
  };

  if (user === null) return <Login onLogin={login} />;
  return (
    <TingPingProvider
      serverUrl={SERVER_URL}
      userId={user}
      authToken={`demo:${user}`} // the example servers' demo auth; use your real session token here
      topics={['news']}
      onNotificationTap={setOpened}
    >
      <Inbox user={user} opened={opened} onLogout={logout} />
    </TingPingProvider>
  );
}

function Login({ onLogin }: { onLogin: (user: string) => void }) {
  const [name, setName] = useState('alice');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim()) onLogin(name.trim());
  };
  return (
    <main>
      <h1>tingping example</h1>
      <form onSubmit={submit}>
        <label>
          Sign in as <input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </label>
        <button type="submit">Sign in</button>
      </form>
      <p className="hint">Demo auth: the server trusts the name you type. Every user belongs to company comp_99.</p>
    </main>
  );
}

function Inbox({ user, opened, onLogout }: { user: string; opened: NotificationFrame | null; onLogout: () => void }) {
  const { status, notifications, error, pushPermission, pushEnabled, requestPushPermission, unregister, clearNotifications } =
    useTingPing();

  const logout = async () => {
    await unregister(); // removes this device and its push subscription from the server
    onLogout();
  };

  return (
    <main>
      <header>
        <h1>Hi {user}</h1>
        <span className={`status status-${status}`}>{status}</span>
        <button onClick={logout}>Sign out</button>
      </header>

      {error && <p className="error">{error.message}</p>}

      <section className="push">
        {pushEnabled ? (
          <p>Web Push is on: you will get notifications even with this tab closed.</p>
        ) : pushPermission === 'unsupported' ? (
          <p>This browser does not support Web Push; notifications arrive while the page is open.</p>
        ) : pushPermission === 'denied' ? (
          <p>Notifications are blocked for this site in the browser settings.</p>
        ) : (
          <button onClick={() => void requestPushPermission()}>Enable notifications when this tab is closed</button>
        )}
      </section>

      {opened && (
        <p className="opened">
          You opened: <strong>{opened.notification?.title ?? 'a data update'}</strong>
        </p>
      )}

      <section>
        <h2>
          Notifications <button onClick={clearNotifications}>Clear</button>
        </h2>
        {notifications.length === 0 ? (
          <p className="hint">
            Nothing yet. Send one with the agent:
            <code>python agent.py send --user {user} --title "Hello" --body "From the agent"</code>
          </p>
        ) : (
          <ul>
            {notifications.map((frame) => (
              <li key={frame.message_id}>
                <strong>{frame.notification?.title ?? 'Data update'}</strong>
                {frame.collapsed_count > 1 && <span className="badge">{frame.collapsed_count} events</span>}
                {frame.notification?.body && <p>{frame.notification.body}</p>}
                {Object.keys(frame.data).length > 0 && <pre>{JSON.stringify(frame.data, null, 2)}</pre>}
                <time>{new Date(frame.timestamp).toLocaleTimeString()}</time>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
