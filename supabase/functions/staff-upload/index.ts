import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { getStaffIdentity, jsonResponse, supabaseAdmin } from '../_shared/staff.ts';

const EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed.' }, corsHeaders, 405);

  const staff = await getStaffIdentity(req);
  if (!staff || staff.role !== 'admin') return jsonResponse({ error: 'Admin access required.' }, corsHeaders, 403);

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return jsonResponse({ error: 'Choose a valid file.' }, corsHeaders, 400);
  }

  const folder = form.get('folder');
  const file = form.get('file');
  if (typeof folder !== 'string' || !(file instanceof File)) {
    return jsonResponse({ error: 'A file and destination are required.' }, corsHeaders, 400);
  }

  const allowed = folder === 'rules-pdf'
    ? file.type === 'application/pdf'
    : ['payment-qr', 'payment-screenshots'].includes(folder) && file.type.startsWith('image/') && Boolean(EXTENSIONS[file.type]);
  const sizeLimit = folder === 'rules-pdf' ? 10 * 1024 * 1024 : 5 * 1024 * 1024;
  if (!allowed || file.size === 0 || file.size > sizeLimit) {
    return jsonResponse({ error: 'This file type or size is not allowed.' }, corsHeaders, 400);
  }

  const extension = EXTENSIONS[file.type];
  const path = `${folder}/${crypto.randomUUID()}.${extension}`;
  const { error } = await supabaseAdmin.storage.from('uploads').upload(path, file, {
    contentType: file.type,
    cacheControl: '3600',
    upsert: false,
  });
  if (error) return jsonResponse({ error: 'The file could not be uploaded.' }, corsHeaders, 500);

  return jsonResponse({ path }, corsHeaders);
});