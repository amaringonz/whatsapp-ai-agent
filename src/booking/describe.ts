import type { Appointment } from './types.js';

function localTime(iso: string | undefined, timezone: string): string | undefined {
  const date = iso ? new Date(iso) : undefined;
  if (!date || Number.isNaN(date.getTime())) return undefined;
  return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: timezone }).format(date);
}

export function describeAppointment(item: Appointment, timezone: string): string {
  const hold = localTime(item.holdUntil, timezone);
  const parts = [`${item.label} (date ${item.date}, time ${item.time}, appointment id ${item.id})`];
  if (item.channel) parts.push(`booked via ${item.channel === 'web' ? 'the website' : item.channel}`);

  if (item.status === 'pending_payment') {
    parts.push(
      `RESERVED, WAITING FOR PAYMENT${item.amount ? ` of ${item.amount}` : ''}`,
      hold ? `the time is held until ${hold}` : 'the time is held only for a short while',
      item.paymentUrl ? `payment link: ${item.paymentUrl}` : 'no payment link available',
    );
  } else if (item.status === 'payment_expired') {
    parts.push('NOT PAID IN TIME: the hold expired and the time may no longer be free');
  } else if (item.status === 'paid') {
    parts.push(`PAID AND CONFIRMED${item.amount ? ` (${item.amount})` : ''}`);
  } else if (item.status === 'needs_new_time') {
    parts.push('PAID, BUT THE TIME WAS TAKEN while they paid: they need to pick a new time, at no extra cost');
  } else {
    parts.push('CONFIRMED');
  }

  if (item.changesLeft !== undefined) parts.push(`free date changes left: ${item.changesLeft}`);
  return `- ${parts.join('; ')}.`;
}

export function describeAppointments(items: Appointment[], timezone: string): string {
  if (!items.length) return 'This customer has no upcoming appointments.';
  return items.map((item) => describeAppointment(item, timezone)).join('\n');
}

export const appointmentRules = [
  'This list comes from the booking system, by the customer WhatsApp number, and includes appointments booked on the website. Trust it over what was said earlier in the chat.',
  '- If they already have an active appointment (waiting for payment, paid, confirmed or needing a new time), never book another one. Greet them knowing about it and help with that appointment.',
  '- Waiting for payment: remind them kindly, send the payment link on its own line and say until when the time is held. If they say they already paid, call check_appointments before answering.',
  '- Not paid in time: offer to hold a time again. Call get_availability, confirm the time and call reschedule_appointment (the same time works if it is still free). Then send the payment link it returns.',
  '- Wants another day or time: call get_availability, offer two or three options, confirm, then call reschedule_appointment. Paid or confirmed appointments only have the free date changes listed; if none are left, hand off.',
  '- Paid but needing a new time: apologize briefly, offer times and call reschedule_appointment. It does not use a free change.',
  '- Cancellations and refunds are handled by a person: hand off with a summary.',
  '- Never read out the appointment id; it is only for the tools.',
];
