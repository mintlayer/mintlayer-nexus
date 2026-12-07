import type { APIRoute } from 'astro';
import { resolvePasswordChange, applyPasswordChange } from '@/lib/password-change';
import { json, LOGIN_BODY_LIMIT, readFormWithinLimit } from '@/lib/api-utils';
import { getClientAddress } from '@/lib/auth';

export const POST: APIRoute = async ({ request, clientAddress }) => {
  const form = await readFormWithinLimit(request, LOGIN_BODY_LIMIT);
  if (!form) return json({ ok: false, error: 'Invalid request body' }, 400);

  // form.get() returns string | File | null; a File part would bypass the length
  // check and crash hashPassword. Coerce non-strings to '' so they fail cleanly.
  const str = (v: FormDataEntryValue | null) => (typeof v === 'string' ? v : '');
  const decision = await resolvePasswordChange(
    {
      currentPassword: str(form.get('current_password')),
      newPassword:     str(form.get('new_password')),
      confirmPassword: str(form.get('confirm_password')),
    },
    // Throttle wrong current-password guesses like the login limiter does.
    getClientAddress(request, clientAddress),
  );

  if (!decision.ok) {
    return json({ ok: false, error: decision.error }, decision.httpStatus);
  }

  if (!applyPasswordChange(decision)) {
    return json({ ok: false, error: 'Credentials or session changed. Sign in and try again.' }, 409);
  }
  // The version bump just invalidated every session - including this one.
  // Tell fetch callers so they can redirect to /login instead of showing a
  // success banner that dies on the next click.
  return json({ ok: true, signed_out_everywhere: true }, 200);
};
