import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import {
  getPublicClient,
  getStaffIdentity,
  jsonResponse,
  storagePathFromReference,
  supabaseAdmin,
  type StaffRole,
} from '../_shared/staff.ts';

const STAFF_ROLES: StaffRole[] = ['admin', 'viewer_admin', 'guard'];
const ACCOUNT_EMAILS: Record<StaffRole, string> = {
  admin: 'staff+admin@ashar16.invalid',
  viewer_admin: 'staff+viewer-admin@ashar16.invalid',
  guard: 'staff+guard@ashar16.invalid',
};

type CredentialRow = { role: string; username: string; password: string };

function normalizeRole(value: string): StaffRole | null {
  return STAFF_ROLES.includes(value as StaffRole) ? value as StaffRole : null;
}

async function provisionStaffAccounts(adminUsername: string, initialPassword: string) {
  const { data: currentRoles, error: rolesError } = await supabaseAdmin
    .from('user_roles')
    .select('role');
  if (rolesError) return false;
  const existingRoles = new Set((currentRoles || []).map((row) => row.role));
  if (STAFF_ROLES.every((role) => existingRoles.has(role))) return true;

  const { data: credentials, error: credentialsError } = await supabaseAdmin
    .from('credentials')
    .select('role, username, password');
  if (credentialsError || !credentials) return false;

  const rows = credentials as CredentialRow[];
  const guard = rows.find((row) => row.role === 'guard');
  const viewer = rows.find((row) => row.role === 'viewer_admin');
  if (!guard?.password || !viewer?.password) return false;

  const accounts: Array<{ role: StaffRole; username: string; password: string }> = [
    { role: 'admin', username: adminUsername, password: initialPassword },
    { role: 'viewer_admin', username: adminUsername, password: viewer.password },
    { role: 'guard', username: guard.username, password: guard.password },
  ];
  const { data: listedUsers, error: listedError } = await supabaseAdmin.auth.admin.listUsers({
    page: 1,
    perPage: 1000,
  });
  if (listedError) return false;

  for (const account of accounts) {
    const email = ACCOUNT_EMAILS[account.role];
    const existing = listedUsers.users.find((user) => user.email === email);
    let userId = existing?.id;

    if (userId) {
      const { error } = await supabaseAdmin.auth.admin.updateUserById(userId, {
        password: account.password,
        email_confirm: true,
      });
      if (error) return false;
    } else {
      const { data, error } = await supabaseAdmin.auth.admin.createUser({
        email,
        password: account.password,
        email_confirm: true,
      });
      if (error || !data.user) return false;
      userId = data.user.id;
    }

    const { error: profileError } = await supabaseAdmin
      .from('profiles')
      .upsert({ user_id: userId, username: account.username }, { onConflict: 'user_id' });
    if (profileError) return false;

    const { error: roleError } = await supabaseAdmin
      .from('user_roles')
      .upsert({ user_id: userId, username: account.username, role: account.role }, { onConflict: 'role' });
    if (roleError) return false;
  }

  await supabaseAdmin
    .from('credentials')
    .update({ password: '__managed_by_cloud_auth__', updated_at: new Date().toISOString() })
    .in('role', STAFF_ROLES);
  return true;
}

async function handleLogin(body: Record<string, unknown>, cors: HeadersInit) {
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!username || !password || username.length > 120 || password.length > 512) {
    return jsonResponse({ error: 'Enter a valid username and password.' }, cors, 400);
  }

  const { data: roleRows, error: roleError } = await supabaseAdmin
    .from('user_roles')
    .select('role, username')
    .eq('username', username);

  if (roleError) return jsonResponse({ error: 'Staff sign-in is unavailable.' }, cors, 503);

  if (!roleRows || roleRows.length === 0) {
    const initialPassword = Deno.env.get('INITIAL_ADMIN_PASSWORD') || '';
    const { data: adminCredential } = await supabaseAdmin
      .from('credentials')
      .select('username')
      .eq('role', 'admin')
      .maybeSingle();
    if (!initialPassword || username !== adminCredential?.username || password !== initialPassword) {
      return jsonResponse({ error: 'Invalid username or password.' }, cors, 401);
    }
    const provisioned = await provisionStaffAccounts(username, initialPassword);
    if (!provisioned) return jsonResponse({ error: 'Staff sign-in setup could not be completed.' }, cors, 503);
  }

  const { data: availableRoles, error: availableError } = await supabaseAdmin
    .from('user_roles')
    .select('role, username')
    .eq('username', username);
  if (availableError || !availableRoles?.length) {
    return jsonResponse({ error: 'Invalid username or password.' }, cors, 401);
  }

  const authClient = getPublicClient();
  for (const row of availableRoles) {
    const role = normalizeRole(row.role);
    if (!role) continue;
    const { data, error } = await authClient.auth.signInWithPassword({
      email: ACCOUNT_EMAILS[role],
      password,
    });
    if (!error && data.session) {
      return jsonResponse({
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        role,
        username: row.username,
      }, cors);
    }
  }

  return jsonResponse({ error: 'Invalid username or password.' }, cors, 401);
}

async function handlePasswordChange(body: Record<string, unknown>, req: Request, cors: HeadersInit) {
  const staff = await getStaffIdentity(req);
  if (!staff || staff.role !== 'admin') return jsonResponse({ error: 'Admin access required.' }, cors, 403);

  const targetRole = typeof body.targetRole === 'string' ? normalizeRole(body.targetRole) : null;
  const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!targetRole || newPassword.length < 6 || newPassword.length > 512 || !reason || reason.length > 1000) {
    return jsonResponse({ error: 'Provide a valid new password and reason.' }, cors, 400);
  }

  const { data: target, error: targetError } = await supabaseAdmin
    .from('user_roles')
    .select('user_id, username')
    .eq('role', targetRole)
    .maybeSingle();
  if (targetError || !target) return jsonResponse({ error: 'The selected staff account was not found.' }, cors, 404);

  const { error: updateError } = await supabaseAdmin.auth.admin.updateUserById(target.user_id, {
    password: newPassword,
  });
  if (updateError) return jsonResponse({ error: 'The password could not be changed.' }, cors, 400);

  await supabaseAdmin
    .from('credentials')
    .update({ password: '__managed_by_cloud_auth__', updated_at: new Date().toISOString() })
    .eq('role', targetRole);

  const { error: logError } = await supabaseAdmin.from('password_change_logs').insert({
    changed_by: staff.username,
    target_role: targetRole,
    target_username: target.username,
    reason,
  });
  if (logError) return jsonResponse({ error: 'Password changed, but the audit entry could not be saved.' }, cors, 500);
  return jsonResponse({ success: true }, cors);
}

async function handlePasswordLogs(req: Request, cors: HeadersInit) {
  const staff = await getStaffIdentity(req);
  if (!staff || staff.role !== 'admin') return jsonResponse({ error: 'Admin access required.' }, cors, 403);

  const { data, error } = await supabaseAdmin
    .from('password_change_logs')
    .select('*')
    .order('changed_at', { ascending: false });
  if (error) return jsonResponse({ error: 'Password history is unavailable.' }, cors, 500);

  return jsonResponse({ logs: data || [] }, cors);
}

async function handleResolveAssets(body: Record<string, unknown>, cors: HeadersInit) {
  const paths = Array.isArray(body.paths) ? body.paths.filter((path): path is string => typeof path === 'string') : [];
  if (paths.length > 4) return jsonResponse({ error: 'Too many files requested.' }, cors, 400);

  const urls: Record<string, string> = {};
  for (const reference of paths) {
    const path = storagePathFromReference(reference);
    if (!path || !(path.startsWith('rules-pdf/') || path.startsWith('payment-qr/'))) continue;
    const { data, error } = await supabaseAdmin.storage.from('uploads').createSignedUrl(path, 3600);
    if (!error && data?.signedUrl) urls[reference] = data.signedUrl;
  }
  return jsonResponse({ urls }, cors);
}

async function handlePrivateFiles(body: Record<string, unknown>, req: Request, cors: HeadersInit) {
  const staff = await getStaffIdentity(req);
  if (!staff || !['admin', 'viewer_admin'].includes(staff.role)) {
    return jsonResponse({ error: 'Staff access required.' }, cors, 403);
  }
  const paths = Array.isArray(body.paths) ? body.paths.filter((path): path is string => typeof path === 'string') : [];
  if (paths.length > 100) return jsonResponse({ error: 'Too many files requested.' }, cors, 400);

  const urls: Record<string, string> = {};
  for (const reference of paths) {
    const path = storagePathFromReference(reference);
    if (!path || !path.startsWith('payment-screenshots/')) continue;
    const { data, error } = await supabaseAdmin.storage.from('uploads').createSignedUrl(path, 3600);
    if (!error && data?.signedUrl) urls[reference] = data.signedUrl;
  }
  return jsonResponse({ urls }, cors);
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed.' }, corsHeaders, 405);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid request.' }, corsHeaders, 400);
  }

  switch (body.action) {
    case 'login': return await handleLogin(body, corsHeaders);
    case 'password-change': return await handlePasswordChange(body, req, corsHeaders);
    case 'password-logs': return await handlePasswordLogs(req, corsHeaders);
    case 'resolve-assets': return await handleResolveAssets(body, corsHeaders);
    case 'private-file-urls': return await handlePrivateFiles(body, req, corsHeaders);
    default: return jsonResponse({ error: 'Unknown action.' }, corsHeaders, 400);
  }
});