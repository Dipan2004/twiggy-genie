// @vitest-environment jsdom
/** The account forms (city, MCP tokens). fetch is a scripted server; the real one is tested in apps/server/test. */
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Profile } from '../src/api.ts';
import { Auth, CITIES } from '../src/Auth.tsx';
import { ProfileEditor } from '../src/ProfileEditor.tsx';

type Handler = (body: Record<string, unknown> | null) => Response | Promise<Response>;
const calls: { key: string; body: Record<string, unknown> | null }[] = [];
let routes: Record<string, Handler> = {};
const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  calls.length = 0;
  routes = {};
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url}`;
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ key, body });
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
