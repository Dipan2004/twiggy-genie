import { useState, type FormEvent } from 'react';
import { api, issuesByField, type Profile } from './api.ts';
import { Field } from './ui.tsx';

export const DIETS = ['any', 'veg', 'jain', 'eggetarian', 'nonveg'];
/** The catalogue's cities, for the select only: the server decides. A test compares them with the dataset. */
export const CITIES = ['Bengaluru', 'Chennai', 'Delhi', 'Hyderabad', 'Mumbai', 'Pune'];
export const list = (s: string) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
/** the server's message for a field, including list items ("allergens.0") */
export const errFor = (m: Record<string, string>, key: string) =>
  m[key] ?? Object.entries(m).find(([p]) => p.startsWith(`${key}.`))?.[1];
/** messages the server could not tie to one of our fields */
export const loose = (m: Record<string, string>, keys: string[]) =>
  Object.entries(m)
    .filter(([p]) => !keys.some((k) => p === k || p.startsWith(`${k}.`)))
    .map(([, v]) => v);

/** A person without a supported city (an older account) sees no choice made for them. */
export function CityField({ value, error }: { value?: string | null; error?: string | undefined }) {
  return (
    <Field label="City" error={error}>
      {(p) => (
        <select
          {...p}
          name="city"
          required
          defaultValue={value && CITIES.includes(value) ? value : ''}
          autoComplete="address-level2"
        >
          <option value="" disabled>
            Choose your city
          </option>
          {CITIES.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
      )}
    </Field>
  );
}

export function Brand() {
  return (
    <p className="brand">
      Twiggy <span>Genie</span>
    </p>
  );
}

export function Auth({ onDone }: { onDone: (u: Profile, csrf: string) => void }) {
  const [signup, setSignup] = useState(false);
  const [err, setErr] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const KEYS = ['email', 'password', 'delivery_address', 'city', 'diet', 'allergens', 'budget_inr'];

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const v = (k: string) => String(f.get(k) ?? '');
    const body = signup
      ? {
          email: v('email'),
          password: v('password'),
          delivery_address: v('delivery_address'),
          city: v('city'),
          diet: v('diet'),
          allergens: list(v('allergens')),
          ...(v('budget') ? { budget_inr: Number(v('budget')) } : {}),
        }
      : { email: v('email'), password: v('password') };
    setBusy(true);
    setErr('');
    setFields({});
    try {
      const r = await api<{ user: Profile; csrf_token: string }>(
        'POST',
        signup ? '/api/auth/signup' : '/api/auth/login',
        body,
      );
      onDone(r.user, r.csrf_token);
    } catch (x) {
      const m = issuesByField(x);
      setFields(m);
      // the submit button was disabled while waiting, so focus would otherwise fall to the page: send it to the first problem
      setTimeout(() => form.querySelector<HTMLElement>('[aria-invalid=true]')?.focus(), 0);
      const extra = loose(m, KEYS);
      // with field messages shown below, the top line only says where to look
      setErr(
        Object.keys(m).length && !extra.length
          ? 'Check the fields marked below'
          : [(x as Error).message, ...extra].join('. '),
      );
    } finally {
      setBusy(false);
    }
  }

  const budgetErr = errFor(fields, 'budget_inr');
  return (
    <main className="auth-page">
      <form
        className="auth"
        onSubmit={submit}
        aria-label={signup ? 'Sign up' : 'Sign in'}
        noValidate={false}
      >
        <Brand />
        <h1>{signup ? 'Create your account' : 'Sign in'}</h1>
        <p className="lede">Order food by describing it. Nothing is placed until you approve it.</p>
        <Field label="Email" error={errFor(fields, 'email')}>
          {(p) => <input {...p} name="email" type="email" required autoComplete="email" />}
        </Field>
        <Field
          label="Password"
          error={errFor(fields, 'password')}
          {...(signup ? { hint: 'At least 10 characters' } : {})}
        >
          {(p) => (
            <input
              {...p}
              name="password"
              type="password"
              required
              minLength={signup ? 10 : 1}
              autoComplete={signup ? 'new-password' : 'current-password'}
            />
          )}
        </Field>
        {signup && (
          <>
            <fieldset>
              <legend>Delivery</legend>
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
                    placeholder="Flat, street, area"
                    autoComplete="street-address"
                  />
                )}
              </Field>
              <CityField error={errFor(fields, 'city')} />
            </fieldset>
            <fieldset>
              <legend>Food preferences</legend>
              <Field label="Diet" error={errFor(fields, 'diet')}>
                {(p) => (
                  <select {...p} name="diet" defaultValue="any">
                    {DIETS.map((d) => (
                      <option key={d}>{d}</option>
                    ))}
                  </select>
                )}
              </Field>
              <Field
                label="Allergies"
                hint="Separate with commas"
                error={errFor(fields, 'allergens')}
              >
                {(p) => <input {...p} name="allergens" placeholder="peanut, fish" />}
              </Field>
              <Field label="Budget per order (₹)" error={budgetErr}>
                {(p) => <input {...p} name="budget" type="number" min={1} inputMode="numeric" />}
              </Field>
            </fieldset>
          </>
        )}
        {err && (
          <p role="alert" className="form-error">
            {err}
          </p>
        )}
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? 'Please wait' : signup ? 'Create account' : 'Sign in'}
        </button>
        <button
          type="button"
          className="btn quiet"
          onClick={() => {
            setSignup(!signup);
            setErr('');
            setFields({});
          }}
        >
          {signup ? 'I already have an account' : 'Create an account'}
        </button>
      </form>
    </main>
  );
}
