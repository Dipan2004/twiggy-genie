/**
 * Request schemas for the auth/profile plane (T06). Strict where a human edits data,
 * lenient where the mandatory eval-token contract demands it (HANDOFF §4.1).
 * Diet and allergens are normalised through core so every entry point agrees.
 */
import { normalizeAllergens, normalizeDiet, type Diet } from '@twiggy/core';
import { z } from 'zod';

export const MAX_ADDRESS = 300;
export const MAX_CITY = 80;
const MAX_ALLERGENS = 50;
const MAX_ALLERGEN_LEN = 100;
export const MAX_BUDGET_INR = 10_000_000;

/* eslint-disable-next-line no-control-regex -- rejecting control characters is the point */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Non-empty, non-whitespace, <= 300 chars, no control characters. Trimmed. */
const address = z
  .string()
  .transform((s) => s.trim())
  .pipe(
    z
      .string()
      .min(1, 'delivery_address must not be blank')
      .max(MAX_ADDRESS, `delivery_address must be at most ${MAX_ADDRESS} characters`)
      .refine(
        (s) => !CONTROL_CHARS.test(s),
        'delivery_address must not contain control characters',
      ),
  );

/** Shape only. Which cities are supported is the catalogue's decision (`supportedCity` in auth/store.ts). */
const city = z
  .string('city is required and must be a supported city')
  .transform((s) => s.trim())
  .pipe(z.string().min(1, 'city must not be blank').max(MAX_CITY));

/** Canonical diet: the brief's four values plus documented aliases; anything else is a 400, never a default. */
const diet = z.unknown().transform((v, ctx): Diet => {
  const d = normalizeDiet(v);
  if (!d) {
    ctx.addIssue({
      code: 'custom',
      message: 'diet must be one of veg, jain, eggetarian, nonveg (or a documented alias)',
    });
    return z.NEVER;
  }
  return d;
});

/** Arbitrary strings are accepted (unknown ones stay in the profile and block later as UNKNOWN). */
const allergens = z
  .array(z.string().max(MAX_ALLERGEN_LEN))
  .max(MAX_ALLERGENS)
  .transform((a) => normalizeAllergens(a));

const budget = z.number().int().positive().max(MAX_BUDGET_INR);
const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);

const email = z
  .string()
  .transform((s) => s.trim().toLowerCase())
  .pipe(
    z
      .string()
      .max(254)
      .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'email is not valid'),
  );

/** 10..128 chars; scrypt takes any bytes, the cap only bounds CPU/memory. */
const password = z.string().min(10, 'password must be at least 10 characters').max(128);

const displayName = z
  .string()
  .transform((s) => s.trim())
  .pipe(z.string().min(1).max(80));

const latLngPair = (o: {
  home_lat?: number | null | undefined;
  home_lng?: number | null | undefined;
}) =>
  (o.home_lat === undefined) === (o.home_lng === undefined) &&
  (o.home_lat === null) === (o.home_lng === null);

export const signupSchema = z
  .strictObject({
    email,
    password,
    display_name: displayName.optional(),
    delivery_address: address, // required: missing, null, empty and blank are all 400
    city, // required: without one there is no delivery point, so no ETA and no order
    diet: diet.optional(),
    allergens: allergens.optional(),
    budget_inr: budget.optional(),
    home_lat: lat.optional(),
    home_lng: lng.optional(),
  })
  .refine(latLngPair, { message: 'home_lat and home_lng must be given together' });

export const loginSchema = z.strictObject({ email, password: z.string().min(1).max(128) });

/** Partial update. delivery_address and city may change but can never be null/empty; budget/lat/lng may be cleared with null. */
export const profileUpdateSchema = z
  .strictObject({
    display_name: displayName.optional(),
    delivery_address: address.optional(),
    city: city.optional(),
    diet: diet.optional(),
    allergens: allergens.optional(),
    budget_inr: budget.nullable().optional(),
    home_lat: lat.nullable().optional(),
    home_lng: lng.nullable().optional(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: 'no fields to update' })
  .refine(latLngPair, { message: 'home_lat and home_lng must be given together (or both null)' });

/**
 * POST /api/eval/token body. Lenient on purpose: unknown keys are ignored (never acted on, never an error),
 * allergens are arbitrary strings, budget may be a number or a digit string. A missing/invalid diet is a 400:
 * defaulting to `any` would be the most permissive choice, and the policy must fail closed.
 */
/** "any city string": blank means omitted; only an absurd length is refused. */
const evalCity = z
  .string()
  .max(200)
  .transform((s) => s.trim() || undefined);

export const evalTokenSchema = z.looseObject({
  diet,
  allergens: allergens.nullish().transform((a) => a ?? []),
  city: evalCity.nullish().transform((c) => c ?? undefined),
  budget: z
    .union([
      z.number(),
      z
        .string()
        .regex(/^\d{1,8}$/)
        .transform(Number),
    ])
    .pipe(budget)
    .nullish()
    .transform((b) => b ?? undefined),
  address: address.nullish().transform((a) => a ?? undefined),
});

export type SignupInput = z.infer<typeof signupSchema>;
export type ProfileUpdate = z.infer<typeof profileUpdateSchema>;
export type EvalTokenInput = z.infer<typeof evalTokenSchema>;
