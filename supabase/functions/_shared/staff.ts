import { createClient } from 'npm:@supabase/supabase-js@2';

function requiredEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export const supabaseAdmin = createClient(
  requiredEnv('SUPABASE_URL'),
  requiredEnv('SUPABASE_SERVICE_ROLE_KEY'),
  { auth: { persistSession: false, autoRefreshToken: false } },
);

export type StaffRole = 'admin' | 'viewer_admin' | 'guard';

export interface StaffIdentity {
  userId: string;
  username: string;
  role: StaffRole;
}

export async function getStaffIdentity(req: Request): Promise<StaffIdentity | null> {
  const authorization = req.headers.get('authorization') || '';
  const token = authorization.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;

  const { data: userData, error: userError } = await supabaseAdmin.auth.getUser(token);
  if (userError || !userData.user) return null;

  const { data: roleData, error: roleError } = await supabaseAdmin
    .from('user_roles')
    .select('role, username')
    .eq('user_id', userData.user.id)
    .maybeSingle();

  if (roleError || !roleData) return null;
  if (!['admin', 'viewer_admin', 'guard'].includes(roleData.role)) return null;

  return {
    userId: userData.user.id,
    role: roleData.role as StaffRole,
    username: roleData.username,
  };
}

export function getPublicClient() {
  return createClient(
    requiredEnv('SUPABASE_URL'),
    requiredEnv('SUPABASE_ANON_KEY'),
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
}

export function jsonResponse(
  body: unknown,
  corsHeaders: HeadersInit,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

export function storagePathFromReference(reference: string): string | null {
  if (!reference.startsWith('http')) return reference.replace(/^\/+/, '');
  try {
    const url = new URL(reference);
    for (const marker of ['/storage/v1/object/public/uploads/', '/storage/v1/object/sign/uploads/']) {
      const index = url.pathname.indexOf(marker);
      if (index >= 0) return decodeURIComponent(url.pathname.slice(index + marker.length));
    }
  } catch {
    return null;
  }
  return null;
}