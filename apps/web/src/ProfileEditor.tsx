import { useState, type FormEvent } from 'react';
import { api, issuesByField, type Profile } from './api.ts';
import { DIETS, errFor, list, loose } from './Auth.tsx';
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
        ...(v('city') ? { city: v('city') } : {}),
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
      <Field label="City" error={errFor(fields, 'city')}>
        {(p) => <input {...p} name="city" maxLength={80} defaultValue={user.city ?? ''} />}
      </Field>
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
  );
}
