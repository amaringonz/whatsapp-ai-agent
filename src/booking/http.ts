import type {
  Appointment,
  AppointmentStatus,
  BookingProvider,
  BookingRequest,
  BookingResult,
  Day,
  RescheduleRequest,
  RescheduleResult,
} from './types.js';

const statuses: AppointmentStatus[] = ['pending_payment', 'payment_expired', 'paid', 'needs_new_time', 'confirmed'];
const rescheduleReasons = ['slot_taken', 'reschedule_limit', 'not_found', 'already_started', 'invalid'] as const;

const text = (value: unknown, max = 300) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined);
const secureUrl = (value: unknown) => {
  const url = text(value, 500);
  return url?.startsWith('https://') ? url : undefined;
};

export function toAppointment(value: unknown): Appointment | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const item = value as Record<string, unknown>;
  const id = text(item.id, 100);
  const date = text(item.date, 10);
  const time = text(item.time, 5);
  const status = statuses.find((entry) => entry === item.status);
  if (!id || !date || !time || !status) return undefined;
  const optional = {
    channel: text(item.channel, 30),
    name: text(item.name, 120),
    email: text(item.email, 200),
    interest: text(item.interest, 120),
    amount: text(item.amount, 30),
    paymentUrl: secureUrl(item.paymentUrl),
    holdUntil: text(item.holdUntil, 40),
    changesLeft: typeof item.changesLeft === 'number' && item.changesLeft >= 0 ? Math.floor(item.changesLeft) : undefined,
  };
  return {
    id,
    status,
    date,
    time,
    label: text(item.label, 200) ?? `${date} ${time}`,
    ...Object.fromEntries(Object.entries(optional).filter(([, entry]) => entry !== undefined)),
  };
}

export class HttpBookingProvider implements BookingProvider {
  constructor(
    private readonly options: { baseUrl: string; token: string; fetch?: typeof fetch },
  ) {}

  private url(path: string): string {
    return `${this.options.baseUrl.replace(/\/$/, '')}/${path}`;
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.options.token}`, 'Content-Type': 'application/json' };
  }

  private send(path: string, init: RequestInit = {}, timeoutMs = 8_000): Promise<Response> {
    const request = this.options.fetch ?? fetch;
    return request(this.url(path), { ...init, headers: this.headers(), signal: AbortSignal.timeout(timeoutMs) });
  }

  async availability(): Promise<Day[]> {
    const response = await this.send('availability');
    if (!response.ok) throw new Error(`Booking availability ${response.status}`);
    const data = (await response.json()) as { days?: Day[] };
    return data.days ?? [];
  }

  async appointments(phone: string): Promise<Appointment[] | null> {
    const response = await this.send(`appointments?phone=${encodeURIComponent(phone)}`);
    if (response.status === 404 || response.status === 405) return null;
    if (response.status === 422) return [];
    if (!response.ok) throw new Error(`Booking appointments ${response.status}`);
    const data = (await response.json()) as { appointments?: unknown[] };
    return (Array.isArray(data.appointments) ? data.appointments : [])
      .map(toAppointment)
      .filter((item): item is Appointment => Boolean(item));
  }

  async book(body: BookingRequest): Promise<BookingResult> {
    const response = await this.send('appointments', { method: 'POST', body: JSON.stringify(body) }, 15_000);
    const data = (await response.json().catch(() => ({}))) as {
      id?: string;
      code?: string;
      summary?: string;
      message?: string;
      paymentUrl?: string;
      amount?: string;
      holdMinutes?: number;
      appointment?: unknown;
    };

    if (response.ok && data.id) {
      const paymentUrl = secureUrl(data.paymentUrl);
      const amount = text(data.amount, 30);
      const holdMinutes = typeof data.holdMinutes === 'number' && data.holdMinutes > 0 ? data.holdMinutes : undefined;
      return {
        ok: true,
        id: data.id,
        summary: data.summary ?? '',
        ...(paymentUrl ? { paymentUrl } : {}),
        ...(amount ? { amount } : {}),
        ...(holdMinutes ? { holdMinutes } : {}),
      };
    }
    if (response.status === 409 && data.code === 'already_booked') {
      const appointment = toAppointment(data.appointment);
      return {
        ok: false,
        reason: 'already_booked',
        message: data.message ?? 'This customer already has an appointment.',
        ...(appointment ? { appointment } : {}),
      };
    }
    if (response.status === 409) {
      return { ok: false, reason: 'slot_taken', message: data.message ?? 'That time was just taken.' };
    }
    if (response.status === 422) {
      return { ok: false, reason: 'invalid', message: data.message ?? 'Some details are missing or invalid.' };
    }
    return { ok: false, reason: 'unavailable', message: data.message ?? `Booking failed (${response.status}).` };
  }

  async reschedule(id: string, body: RescheduleRequest): Promise<RescheduleResult> {
    const response = await this.send(
      `appointments/${encodeURIComponent(id)}/reschedule`,
      { method: 'POST', body: JSON.stringify(body) },
      15_000,
    );
    const data = (await response.json().catch(() => ({}))) as {
      code?: string;
      message?: string;
      summary?: string;
      appointment?: unknown;
    };

    const appointment = toAppointment(data.appointment);
    if (response.ok && appointment) return { ok: true, appointment, summary: data.summary ?? '' };
    const reason = rescheduleReasons.find((entry) => entry === data.code) ?? 'unavailable';
    return { ok: false, reason, message: data.message ?? `Reschedule failed (${response.status}).` };
  }
}
