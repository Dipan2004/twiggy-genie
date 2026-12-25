// @vitest-environment jsdom
/** The account forms (city, MCP tokens). fetch is a scripted server; the real one is tested in apps/server/test. */
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Profile } from '../src/api.ts';
import { setCsrf } from '../src/api.ts';
import { Auth, CITIES } from '../src/Auth.tsx';
import { ProfileEditor } from '../src/ProfileEditor.tsx';

type Handler = (body: Record<string, unknown> | null) => Response | Promise<Response>;
const calls: { key: string; body: Record<string, unknown> | null; csrf: string | null }[] = [];
let routes: Record<string, Handler> = {};
const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  calls.length = 0;
  routes = {};
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url}`;
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ key, body, csrf: new Headers(init.headers).get('x-csrf-token') });
    return routes[key]?.(body) ?? json({ error: { code: 'NOT_FOUND', message: key } }, 404);
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const user: Profile = {
  id: 'u1',
  email: 'a@b.co',
  display_name: null,
  diet: 'any',
  allergens: [],
  city: 'Pune',
  delivery_address: '12 MG Road',
  budget_inr: 500,
};

describe('city', () => {
  const options = (s: HTMLSelectElement) => [...s.options].map((o) => o.value).filter(Boolean);

  it('the list in the page is exactly the cities of the dataset', () => {
    const rows = JSON.parse(readFileSync('data/twiggy_genie_v1/restaurants.json', 'utf8')) as {
      city: string;
    }[];
    expect([...CITIES].sort()).toEqual([...new Set(rows.map((r) => r.city))].sort());
  });

  it('signup asks for one of them, picks none by itself, and sends the choice', async () => {
    routes['POST /api/auth/signup'] = () => json({ user, csrf_token: 'x' }, 201);
    const done = vi.fn();
    render(<Auth onDone={done} />);
    fireEvent.click(screen.getByText('Create an account'));
    const city = screen.getByLabelText<HTMLSelectElement>('City');
    expect(city.tagName).toBe('SELECT');
    expect(city.required).toBe(true);
    expect(city.value).toBe('');
    expect(city.validity.valid).toBe(false); // the browser stops the form here
    expect(options(city)).toEqual([...CITIES]);
    fireEvent.change(city, { target: { value: 'Delhi' } });
    fireEvent.submit(city.closest('form')!);
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(calls[0]!.body).toMatchObject({ city: 'Delhi' });
  });

  it('the profile shows the saved city and sends the new one; a profile without a supported city must choose', async () => {
    routes['PUT /api/profile'] = () => json({ user });
    const saved = vi.fn();
    const { unmount } = render(<ProfileEditor user={user} onSaved={saved} />);
    const city = screen.getByLabelText<HTMLSelectElement>('City');
    expect([city.tagName, city.value, city.required]).toEqual(['SELECT', 'Pune', true]);
    expect(options(city)).toEqual([...CITIES]);
    fireEvent.change(city, { target: { value: 'Mumbai' } });
    fireEvent.submit(city.closest('form')!);
    await waitFor(() => expect(saved).toHaveBeenCalled());
    expect(calls.find((c) => c.key === 'PUT /api/profile')!.body).toMatchObject({ city: 'Mumbai' });
    unmount();
    for (const old of [null, 'Kolkata']) {
      const r = render(<ProfileEditor user={{ ...user, city: old }} onSaved={saved} />);
      const c = screen.getByLabelText<HTMLSelectElement>('City');
      expect([c.value, c.validity.valid]).toEqual(['', false]);
      r.unmount();
    }
  });
});

describe('MCP tokens', () => {
  const TOKEN = `tg_mcp_${'x'.repeat(43)}`;
  const at = '2026-12-25T10:00:00.000Z';
  const row = (id: string, label: string | null) => ({
    id,
    label,
    created_at: at,
    last_used_at: null,
    expires_at: '2027-01-24T10:00:00.000Z',
  });
  /** a server that keeps its list */
  const server = (rows: ReturnType<typeof row>[]) => {
    routes['GET /api/auth/tokens'] = () => json({ tokens: rows });
    routes['POST /api/auth/tokens'] = (b) => {
      const made = row('new', (b?.label as string) ?? null);
      rows.unshift(made);
      return json({ ...made, token: TOKEN }, 201);
    };
    for (const r of [...rows])
      routes[`DELETE /api/auth/tokens/${r.id}`] = () => {
        rows.splice(rows.indexOf(r), 1);
        return json({ ok: true });
      };
  };
  const open = async () => {
    render(<ProfileEditor user={user} onSaved={() => undefined} />);
    return within(await screen.findByRole('region', { name: 'Connect your own assistant' }));
  };
  const clipboard = (writeText: (s: string) => Promise<void>) =>
    vi.stubGlobal(
      'navigator',
      Object.assign(Object.create(navigator), { clipboard: { writeText } }),
    );

  it('gives the address and says plainly what a token allows', async () => {
    server([]);
    const s = await open();
    expect(s.getByText(`${location.origin}/mcp`)).toBeTruthy();
    expect(s.getByText(/can place orders as you/).textContent).toMatch(
      /confirmation step does not apply/,
    );
    expect(await s.findByText('You have no active tokens')).toBeTruthy();
  });

  it('creates a token with the csrf header, shows it until it is copied, then never again', async () => {
    server([]);
    setCsrf('csrf-9');
    const copy = vi.fn(async () => undefined);
    clipboard(copy);
    const s = await open();
    fireEvent.change(s.getByLabelText('Name for the token'), { target: { value: ' Cursor ' } });
    fireEvent.submit(s.getByRole('form', { name: 'New token' }));
    const box = (await s.findByLabelText('Your new token')) as HTMLInputElement;
    expect([box.value, box.readOnly]).toEqual([TOKEN, true]);
    expect(calls.find((c) => c.key === 'POST /api/auth/tokens')).toMatchObject({
      body: { label: 'Cursor' },
      csrf: 'csrf-9',
    });
    expect(await s.findByText('Cursor')).toBeTruthy();
    fireEvent.click(s.getByRole('button', { name: 'Copy' }));
    await s.findByText(/^Copied/);
    expect(copy).toHaveBeenCalledWith(TOKEN);
    expect(s.queryByLabelText('Your new token')).toBeNull();
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });

  it('a failed copy keeps the token on screen', async () => {
    server([]);
    clipboard(() => Promise.reject(new Error('denied')));
    const s = await open();
    fireEvent.submit(s.getByRole('form', { name: 'New token' }));
    await s.findByLabelText('Your new token');
    fireEvent.click(s.getByRole('button', { name: 'Copy' }));
    await s.findByText(/Could not copy/);
    expect((s.getByLabelText('Your new token') as HTMLInputElement).value).toBe(TOKEN);
  });

  it("revokes the chosen token and shows the server's own refusal", async () => {
    server([row('a', 'Laptop'), row('b', null)]);
    const s = await open();
    fireEvent.click(await s.findByRole('button', { name: /Revoke Laptop/ }));
    await waitFor(() => expect(s.queryByText('Laptop')).toBeNull());
    expect(s.getByText('Unnamed token')).toBeTruthy();
    routes['POST /api/auth/tokens'] = () =>
      json({ error: { code: 'TOKEN_LIMIT', message: 'You already have 5 active tokens' } }, 409);
    fireEvent.submit(s.getByRole('form', { name: 'New token' }));
    expect((await s.findByRole('alert')).textContent).toBe('You already have 5 active tokens');
    expect(s.queryByLabelText('Your new token')).toBeNull();
  });
});
