import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { jsonResponse, supabaseAdmin } from '../_shared/staff.ts';

const REQUIRED_KEYS = ['flatNumber', 'name', 'phone', 'eventType', 'date', 'timeSlot', 'hall', 'userType', 'memberCount'];

function validText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= limit;
}

function responseError(message: string, status = 400) {
  return jsonResponse({ error: message }, corsHeaders, status);
}

async function getMatchingBooking(idValue: unknown, flatValue: unknown) {
  if (!validText(idValue, 16) || !validText(flatValue, 40)) return null;
  const { data } = await supabaseAdmin
    .from('bookings')
    .select('*')
    .eq('id', idValue.trim().toUpperCase())
    .maybeSingle();
  if (!data || data.flat_number.trim().toLowerCase() !== flatValue.trim().toLowerCase()) return null;
  return data;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return responseError('Method not allowed.', 405);

  const contentType = req.headers.get('content-type') || '';
  if (contentType.includes('multipart/form-data')) {
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return responseError('Invalid booking form.');
    }
    if (form.get('action') !== 'create') return responseError('Unknown action.');

    let booking: Record<string, unknown>;
    try {
      const raw = form.get('booking');
      if (typeof raw !== 'string') return responseError('Booking details are required.');
      booking = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return responseError('Invalid booking details.');
    }
    for (const key of REQUIRED_KEYS) {
      if (booking[key] === undefined || booking[key] === null || booking[key] === '') return responseError('Complete all required booking fields.');
    }
    if (!/^\d{10}$/.test(String(booking.phone)) || !Number.isInteger(Number(booking.memberCount))) {
      return responseError('Enter a valid phone number and attendee count.');
    }

    const userType = String(booking.userType);
    const paymentFile = form.get('screenshot');
    if (userType !== 'society' && !(paymentFile instanceof File)) {
      return responseError('Upload the payment screenshot to continue.');
    }
    if (paymentFile instanceof File && (paymentFile.size === 0 || paymentFile.size > 5 * 1024 * 1024 || !paymentFile.type.startsWith('image/'))) {
      return responseError('The payment screenshot must be an image under 5 MB.');
    }

    const id = crypto.randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase();
    let screenshotPath: string | null = null;
    if (paymentFile instanceof File) {
      const extension = paymentFile.type === 'image/png' ? 'png' : paymentFile.type === 'image/webp' ? 'webp' : 'jpg';
      screenshotPath = `payment-screenshots/${id}/${crypto.randomUUID()}.${extension}`;
      const { error: uploadError } = await supabaseAdmin.storage.from('uploads').upload(screenshotPath, paymentFile, {
        contentType: paymentFile.type,
        cacheControl: '3600',
        upsert: false,
      });
      if (uploadError) return responseError('Payment proof could not be uploaded.', 500);
    }

    const dbBooking = {
      id,
      flat_number: String(booking.flatNumber).trim(),
      name: String(booking.name).trim(),
      phone: String(booking.phone).trim(),
      event_type: String(booking.eventType).trim(),
      date: String(booking.date),
      time_slot: String(booking.timeSlot),
      custom_start_hour: booking.customStartHour ?? null,
      custom_end_hour: booking.customEndHour ?? null,
      hall: String(booking.hall),
      user_type: userType,
      member_count: Number(booking.memberCount),
      custom_data: typeof booking.customData === 'object' && booking.customData !== null ? booking.customData : {},
    };
    const { data, error } = await supabaseAdmin.rpc('create_guest_booking', {
      p_booking: dbBooking,
      p_screenshot_path: screenshotPath,
    });

    if (error || !data) {
      if (screenshotPath) await supabaseAdmin.storage.from('uploads').remove([screenshotPath]);
      const message = error?.message?.includes('BOOKING_SLOT_UNAVAILABLE')
        ? 'That time slot was just booked. Please choose another available time.'
        : error?.message?.includes('BOOKING_MEMBER_HALL_REQUIRED')
          ? 'Please select both halls for more than 80 attendees.'
          : 'Booking details could not be confirmed. Please review the form and try again.';
      return responseError(message, error?.message?.includes('BOOKING_SLOT_UNAVAILABLE') ? 409 : 400);
    }

    const row = Array.isArray(data) ? data[0] : data;
    let screenshotUrl: string | undefined;
    if (screenshotPath) {
      const { data: signed } = await supabaseAdmin.storage.from('uploads').createSignedUrl(screenshotPath, 3600);
      screenshotUrl = signed?.signedUrl;
    }
    return jsonResponse({ booking: row, screenshotUrl }, corsHeaders, 201);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return responseError('Invalid request.');
  }

  const action = body.action;
  if (action === 'lookup') {
    const booking = await getMatchingBooking(body.id, body.flatNumber);
    if (!booking) return responseError('No booking found matching those details.', 404);
    return jsonResponse({ booking }, corsHeaders);
  }

  if (action === 'cancel') {
    if (!validText(body.id, 16) || !validText(body.flatNumber, 40)) return responseError('Enter both Booking ID and Flat Number.');
    const { data, error } = await supabaseAdmin.rpc('cancel_guest_booking', {
      p_booking_id: body.id.trim().toUpperCase(),
      p_flat_number: body.flatNumber.trim(),
    });
    if (error || !data) return responseError('This booking could not be cancelled.', 409);
    return jsonResponse({ success: true }, corsHeaders);
  }

  if (action === 'reschedule') {
    if (!validText(body.id, 16) || !validText(body.flatNumber, 40) || !validText(body.date, 10)) {
      return responseError('Enter valid booking details and a new date.');
    }
    const { data, error } = await supabaseAdmin.rpc('reschedule_guest_booking', {
      p_booking_id: body.id.trim().toUpperCase(),
      p_flat_number: body.flatNumber.trim(),
      p_new_date: body.date,
    });
    if (error || !data) {
      const message = error?.message?.includes('BOOKING_SLOT_UNAVAILABLE')
        ? 'That time slot is no longer available on the selected date.'
        : 'This booking could not be rescheduled.';
      return responseError(message, 409);
    }
    return jsonResponse({ success: true }, corsHeaders);
  }

  return responseError('Unknown action.');
});