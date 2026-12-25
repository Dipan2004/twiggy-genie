import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, issuesByField, type Profile } from './api.ts';
import { CityField, DIETS, errFor, list, loose } from './Auth.tsx';
import { Field } from './ui.tsx';

/** The delivery address can be changed to another valid address, never cleared (the field is required; the server enforces it). */
export function ProfileEditor({ user, onSaved }: { user: Profile; onSaved: (u: Profile) => void }) {
  const [err, setErr] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const KEYS = ['delivery_address', 'city', 'diet', 'allergens', 'budget_inr'];
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const v = (k: string) => String(f.get(k) ?? '');
    setBusy(true);
    setErr('');
    setFields({});
    try {
      const r = await api<{ user: Profile }>('PUT', '/api/profile', {
        delivery_address: v('delivery_address'),
        city: v('city'),
        diet: v('diet'),
        allergens: list(v('allergens')),
        budget_inr: v('budget') ? Number(v('budget')) : null,
      });
      onSaved(r.user);
    } catch (x) {
      const m = issuesByField(x);
      setFields(m);
      // the submit button was disabled while waiting, so focus would otherwise fall to the page: send it to the first problem
      setTimeout(() => form.querySelector<HTMLElement>('[aria-invalid=true]')?.focus(), 0);
      const extra = loose(m, KEYS);
      setErr(
        Object.keys(m).length && !extra.length
          ? 'Check the fields marked below'
          : [(x as Error).message, ...extra].join('. '),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <form className="profile" onSubmit={save} aria-label="Profile">
        <Field
          label="Delivery address"
          hint="Required. Orders are delivered here"
          error={errFor(fields, 'delivery_address')}
        >
          {(p) => (
            <input
              {...p}
              name="delivery_address"
              required
              maxLength={300}
              defaultValue={user.delivery_address ?? ''}
              data-autofocus
            />
          )}
        </Field>
        <CityField value={user.city} error={errFor(fields, 'city')} />
        <Field label="Diet" error={errFor(fields, 'diet')}>
          {(p) => (
            <select {...p} name="diet" defaultValue={user.diet}>
              {DIETS.map((d) => (
                <option key={d}>{d}</option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Allergies" hint="Separate with commas" error={errFor(fields, 'allergens')}>
          {(p) => <input {...p} name="allergens" defaultValue={user.allergens.join(', ')} />}
        </Field>
        <Field label="Budget per order (₹)" error={errFor(fields, 'budget_inr')}>
          {(p) => (
            <input
              {...p}
              name="budget"
              type="number"
              min={1}
              inputMode="numeric"
              defaultValue={user.budget_inr ?? ''}
            />
          )}
        </Field>
        {err && (
          <p role="alert" className="form-error">
            {err}
          </p>
        )}
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? 'Saving' : 'Save'}
        </button>
      </form>
      <McpTokens />
    </>
  );
}

interface McpToken {
  id: string;
  label: string | null;
  created_at: string;
  last_used_at: string | null;
  expires_at: string;
}
const day = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { dateStyle: 'medium' });

/** Tokens for the person's own assistants. A new one lives in this component only: closing the panel forgets it. */
function McpTokens() {
  const [tokens, setTokens] = useState<McpToken[] | null>(null);
  const [fresh, setFresh] = useState('');
  const [copied, setCopied] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      setTokens((await api<{ tokens: McpToken[] }>('GET', '/api/auth/tokens')).tokens);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setErr('');
    try {
      await action();
    } catch (e) {
      setErr([...Object.values(issuesByField(e)), (e as Error).message][0]!);
    }
    await load();
    setBusy(false);
  }
  const create = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const label = String(new FormData(form).get('label') ?? '').trim();
    void run(async () => {
      const r = await api<{ token: string }>('POST', '/api/auth/tokens', label ? { label } : {});
      setFresh(r.token);
      setCopied('');
      form.reset();
    });
  };
  return (
    <section className="profile" aria-label="Connect your own assistant">
      <h3>Connect your own assistant</h3>
      <p className="note">
        Claude Code, Cursor or MCP Inspector can use Twiggy at <code>{location.origin}/mcp</code>{' '}
        with a token, sent as a Bearer token.
      </p>
      <p>
        An assistant with this token can place orders as you. The Genie&apos;s confirmation step
        does not apply there. Revoke a token as soon as you stop using it.
      </p>
      <p>
        Your saved budget, allergies and diet apply there too, and so does the check for large
        orders. What you only said in a Genie chat does not: an allergy or diet you did not save, or
        a spending limit Genie is still asking you about. Save it to your profile first.
      </p>
      <form className="profile" onSubmit={create} aria-label="New token">
        <Field label="Name for the token" hint="Optional, for example Claude Code on my laptop">
          {(p) => <input {...p} name="label" maxLength={60} autoComplete="off" />}
        </Field>
        <button type="submit" className="btn" disabled={busy}>
          Create token
        </button>
      </form>
      {fresh && (
        <div role="status">
          <Field label="Your new token" hint="Copy it now. It is not shown again">
            {(p) => <input {...p} readOnly value={fresh} onFocus={(e) => e.target.select()} />}
          </Field>
          <button
            type="button"
            className="btn small"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(fresh);
                setFresh('');
                setCopied('Copied. The token is no longer shown.');
              } catch {
                setCopied('Could not copy. Select the token and copy it yourself.');
              }
            }}
          >
            Copy
          </button>
        </div>
      )}
      {copied && (
        <p className="note" role="status">
          {copied}
        </p>
      )}
      {err && (
        <p role="alert" className="form-error">
          {err}
        </p>
      )}
      {tokens?.length === 0 && <p className="note">You have no active tokens</p>}
      {!!tokens?.length && (
        <ul className="orders" aria-label="Active tokens">
          {tokens.map((t) => (
            <li key={t.id}>
              <div className="rest-head">
                <h4>
                  <span className="rname">{t.label ?? 'Unnamed token'}</span>
                  <span className="meta">
                    Created {day(t.created_at)},{' '}
                    {t.last_used_at ? `last used ${day(t.last_used_at)}` : 'never used'}, expires{' '}
                    {day(t.expires_at)}
                  </span>
                </h4>
                <button
                  type="button"
                  className="btn small"
                  disabled={busy}
                  aria-label={`Revoke ${t.label ?? 'unnamed token'}, created ${day(t.created_at)}`}
                  onClick={() =>
                    void run(async () => void (await api('DELETE', `/api/auth/tokens/${t.id}`)))
                  }
                >
                  Revoke
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
