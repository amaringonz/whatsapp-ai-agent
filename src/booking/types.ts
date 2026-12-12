export interface Slot {
  time: string;
  label: string;
}

export interface Day {
  date: string;
  label: string;
  slots: Slot[];
}

export interface BookingRequest {
  name: string;
  phone: string;
  date: string;
  time: string;
  fields: Record<string, string>;
  source: 'whatsapp';
  origin?: BookingOrigin;
}

export interface BookingOrigin {
  source: string;
  medium: string;
  campaign?: string;
  content?: string;
  clickId?: string;
}

export type AppointmentStatus = 'pending_payment' | 'payment_expired' | 'paid' | 'needs_new_time' | 'confirmed';

export interface Appointment {
  id: string;
  status: AppointmentStatus;
  date: string;
  time: string;
  label: string;
  channel?: string;
  name?: string;
  email?: string;
  interest?: string;
  amount?: string;
  paymentUrl?: string;
  holdUntil?: string;
  changesLeft?: number;
}

export type BookingResult =
  | { ok: true; id: string; summary: string; paymentUrl?: string; amount?: string; holdMinutes?: number }
  | { ok: false; reason: 'already_booked'; message: string; appointment?: Appointment }
  | { ok: false; reason: 'slot_taken' | 'invalid' | 'unavailable'; message: string };

export interface RescheduleRequest {
  phone: string;
  date: string;
  time: string;
}

export type RescheduleResult =
  | { ok: true; appointment: Appointment; summary: string }
  | {
      ok: false;
      reason: 'slot_taken' | 'reschedule_limit' | 'not_found' | 'already_started' | 'invalid' | 'unavailable';
      message: string;
    };

export interface BookingProvider {
  availability(): Promise<Day[]>;
  book(request: BookingRequest): Promise<BookingResult>;
  appointments?(phone: string): Promise<Appointment[] | null>;
  reschedule?(id: string, request: RescheduleRequest): Promise<RescheduleResult>;
}
