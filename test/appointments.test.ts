import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildSystemPrompt } from '../src/agent/prompt.js';
import { AgentService } from '../src/agent/service.js';
import { bookingCapabilities, runTool, toolSpecs, type ToolContext } from '../src/agent/tools.js';
import type { AssistantBlock, LanguageModel, ModelRequest, ModelResponse } from '../src/agent/types.js';
import { HttpBookingProvider } from '../src/booking/http.js';
import type { Appointment, BookingProvider, RescheduleRequest } from '../src/booking/types.js';
import { parseBusinessConfig } from '../src/config/business.js';
import { MemoryStore } from '../src/store/memory.js';

const config = parseBusinessConfig(JSON.parse(readFileSync('examples/business.example.json', 'utf8')));
const contact = '50688887777';
const now = new Date('2026-12-01T15:00:00Z');

const pending: Appointment = {
  id: 'a1',
  status: 'pending_payment',
  date: '2026-12-02',
  time: '09:00',
  label: 'miércoles 2 de diciembre a las 9:00 a. m.',
  channel: 'web',
  amount: 'US$50',
  paymentUrl: 'https://example.com/pago/a1',
  holdUntil: '2026-12-01T15:30:00Z',
};

const paid: Appointment = { ...pending, status: 'paid', paymentUrl: undefined, holdUntil: undefined, changesLeft: 2 };

function respond(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function http(handler: (url: string, init?: RequestInit) => Response) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const provider = new HttpBookingProvider({
    baseUrl: 'https://agenda.example.com/api/',
    token: 'secret',
    fetch: (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return handler(url, init);
    }) as typeof fetch,
  });
  return { provider, calls };
}

function context(booking: BookingProvider): ToolContext {
  return { contact, config, booking, onHandoff: async () => undefined, onLead: () => undefined };
}

describe('HttpBookingProvider appointments', () => {
  it('looks up appointments by phone and keeps only safe fields', async () => {
    const { provider, calls } = http(() =>
      respond(200, {
        appointments: [
          { ...pending, paymentUrl: 'http://insecure.example.com', extra: 'x' },
          { id: 'broken' },
          { ...paid, changesLeft: -1 },
        ],
      }),
    );
    const list = await provider.appointments(contact);
    expect(calls[0]?.url).toBe('https://agenda.example.com/api/appointments?phone=50688887777');
    expect(calls[0]?.init?.headers).toMatchObject({ Authorization: 'Bearer secret' });
    expect(list).toHaveLength(2);
    expect(list?.[0]?.paymentUrl).toBeUndefined();
    expect(list?.[0]).not.toHaveProperty('extra');
    expect(list?.[1]).not.toHaveProperty('changesLeft');
  });

  it('treats a missing route as unsupported and an invalid phone as no appointments', async () => {
    expect(await http(() => respond(404, {})).provider.appointments(contact)).toBeNull();
    expect(await http(() => respond(422, { message: 'bad phone' })).provider.appointments('+1 555')).toEqual([]);
    await expect(http(() => respond(503, {})).provider.appointments(contact)).rejects.toThrow('503');
  });

  it('reads the existing appointment when the number already booked', async () => {
    const { provider } = http(() => respond(409, { code: 'already_booked', message: 'Ya tiene cita.', appointment: paid }));
    const result = await provider.book({ name: 'Ana', phone: contact, date: '2026-12-03', time: '10:00', fields: {}, source: 'whatsapp' });
    expect(result).toMatchObject({ ok: false, reason: 'already_booked', appointment: { id: 'a1', status: 'paid' } });
  });

  it('keeps reading a plain 409 as a taken time and passes amount and hold time', async () => {
    const taken = await http(() => respond(409, { message: 'Ocupado' })).provider.book({
      name: 'Ana',
      phone: contact,
      date: '2026-12-03',
      time: '10:00',
      fields: {},
      source: 'whatsapp',
    });
    expect(taken).toMatchObject({ ok: false, reason: 'slot_taken' });

    const booked = await http(() =>
      respond(201, { id: 'b1', summary: 'Apartada.', paymentUrl: 'https://example.com/pago/b1', amount: 'US$50', holdMinutes: 30 }),
    ).provider.book({ name: 'Ana', phone: contact, date: '2026-12-03', time: '10:00', fields: {}, source: 'whatsapp' });
    expect(booked).toEqual({ ok: true, id: 'b1', summary: 'Apartada.', paymentUrl: 'https://example.com/pago/b1', amount: 'US$50', holdMinutes: 30 });
  });

  it('reschedules and maps refusals', async () => {
    const { provider, calls } = http(() => respond(200, { appointment: { ...paid, date: '2026-12-03', changesLeft: 1 }, summary: 'Movida.' }));
    const moved = await provider.reschedule('a/1', { phone: contact, date: '2026-12-03', time: '09:00' });
    expect(calls[0]?.url).toBe('https://agenda.example.com/api/appointments/a%2F1/reschedule');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ phone: contact, date: '2026-12-03', time: '09:00' });
    expect(moved).toMatchObject({ ok: true, summary: 'Movida.', appointment: { date: '2026-12-03', changesLeft: 1 } });

    const limit = await http(() => respond(409, { code: 'reschedule_limit', message: 'Sin cambios.' })).provider.reschedule('a1', {
      phone: contact,
      date: '2026-12-03',
      time: '09:00',
    });
    expect(limit).toEqual({ ok: false, reason: 'reschedule_limit', message: 'Sin cambios.' });

    const missingRoute = await http(() => respond(404, {})).provider.reschedule('a1', { phone: contact, date: '2026-12-03', time: '09:00' });
    expect(missingRoute).toMatchObject({ ok: false, reason: 'unavailable' });
  });
});

describe('appointments in the prompt and tools', () => {
  it('tells the model about the customer appointments and how to handle them', () => {
    const prompt = buildSystemPrompt(config, { now, appointments: [pending] });
    expect(prompt).toContain("## This customer's appointments");
    expect(prompt).toContain('RESERVED, WAITING FOR PAYMENT of US$50');
    expect(prompt).toContain('held until 9:30 AM');
    expect(prompt).toContain('payment link: https://example.com/pago/a1');
    expect(prompt).toContain('booked via the website');
    expect(prompt).toContain('never book another one');
  });

  it('says when there are none or when the lookup failed, and stays out without booking', () => {
    expect(buildSystemPrompt(config, { now, appointments: [] })).toContain('no upcoming appointments');
    expect(buildSystemPrompt(config, { now, appointments: [] })).not.toContain('never book another one');
    expect(buildSystemPrompt(config, { now, appointmentsUnavailable: true })).toContain('Call check_appointments');
    expect(buildSystemPrompt(config, { now })).not.toContain("This customer's appointments");
    const noBooking = { ...config, booking: undefined };
    expect(buildSystemPrompt(noBooking, { now, appointments: [pending] })).not.toContain("This customer's appointments");
  });

  it('offers the lookup and reschedule tools only when the provider supports them', () => {
    const basic: BookingProvider = { availability: async () => [], book: async () => ({ ok: true, id: 'x', summary: '' }) };
    const full: BookingProvider = { ...basic, appointments: async () => [], reschedule: async () => ({ ok: false, reason: 'unavailable', message: '' }) };
    const names = (booking: BookingProvider) => toolSpecs(config, true, bookingCapabilities(booking)).map((tool) => tool.name);
    expect(names(basic)).not.toContain('check_appointments');
    expect(names(full)).toEqual(['hand_off', 'report_misuse', 'get_availability', 'book_appointment', 'check_appointments', 'reschedule_appointment']);
  });

  it('checks appointments again for this contact', async () => {
    const asked: string[] = [];
    const booking: BookingProvider = {
      availability: async () => [],
      book: async () => ({ ok: true, id: 'x', summary: '' }),
      appointments: async (phone) => {
        asked.push(phone);
        return [paid];
      },
    };
    const result = await runTool('check_appointments', {}, context(booking));
    expect(asked).toEqual([contact]);
    expect(result).toContain('PAID AND CONFIRMED (US$50)');
    expect(result).toContain('free date changes left: 2');
  });

  it('reschedules for this contact and resends the payment link when still unpaid', async () => {
    const requests: { id: string; request: RescheduleRequest }[] = [];
    const booking: BookingProvider = {
      availability: async () => [],
      book: async () => ({ ok: true, id: 'x', summary: '' }),
      reschedule: async (id, request) => {
        requests.push({ id, request });
        return { ok: true, appointment: { ...pending, date: '2026-12-03' }, summary: 'Movida al jueves.' };
      },
    };
    const result = await runTool('reschedule_appointment', { appointment_id: 'a1', date: '2026-12-03', time: '09:00' }, context(booking));
    expect(requests).toEqual([{ id: 'a1', request: { phone: contact, date: '2026-12-03', time: '09:00' } }]);
    expect(result).toContain('Movida al jueves.');
    expect(result).toContain('Send them this payment link exactly as written: https://example.com/pago/a1');
  });

  it('explains refusals so the model can react', async () => {
    const refuse = (reason: 'reschedule_limit' | 'slot_taken'): BookingProvider => ({
      availability: async () => [],
      book: async () => ({ ok: false, reason: 'already_booked', message: 'Ya tiene cita.', appointment: paid }),
      reschedule: async () => ({ ok: false, reason, message: 'No.' }),
    });
    const input = { appointment_id: 'a1', date: '2026-12-03', time: '09:00' };
    expect(await runTool('reschedule_appointment', input, context(refuse('reschedule_limit')))).toContain('hand off');
    expect(await runTool('reschedule_appointment', input, context(refuse('slot_taken')))).toContain('get_availability');

    const booked = await runTool('book_appointment', { name: 'Ana', date: '2026-12-03', time: '09:00' }, context(refuse('slot_taken')));
    expect(booked).toContain('Not booked: Ya tiene cita.');
    expect(booked).toContain('PAID AND CONFIRMED');
    expect(booked).toContain('Do not book another one');
  });

  it('includes the amount and hold time when a new booking waits for payment', async () => {
    const booking: BookingProvider = {
      availability: async () => [],
      book: async () => ({ ok: true, id: 'b1', summary: 'Apartada.', paymentUrl: 'https://example.com/pago/b1', amount: 'US$50', holdMinutes: 30 }),
    };
    const result = await runTool('book_appointment', { name: 'Ana', date: '2026-12-03', time: '09:00' }, context(booking));
    expect(result).toContain('waiting for payment of US$50');
    expect(result).toContain('held for 30 minutes');
  });
});

class ScriptedModel implements LanguageModel {
  requests: ModelRequest[] = [];
  constructor(private readonly script: AssistantBlock[][]) {}

  async respond(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(structuredClone(request));
    const content = this.script.shift() ?? [{ type: 'text', text: 'ok' }];
    return { content, stopReason: content.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn' };
  }
}

describe('AgentService with appointments', () => {
  function setup(booking: BookingProvider) {
    const sent: string[] = [];
    const model = new ScriptedModel([[{ type: 'text', text: 'Hola Ana, ya vi tu cita.' }]]);
    const agent = new AgentService({
      config,
      store: new MemoryStore(),
      model,
      booking,
      whatsapp: { markReadAndTyping: async () => undefined, sendText: async (_to, body) => void sent.push(body) },
      notifier: { notify: async () => undefined },
      debounceMs: 0,
      humanPauseHours: 24,
      historyLimit: 40,
      now: () => now,
      sleep: async () => undefined,
    });
    return { agent, model, sent };
  }

  const inbound = { kind: 'inbound' as const, id: 'm1', from: contact, name: 'Ana', timestamp: 0, text: 'Hola' };

  it('looks up the appointments of the person writing before answering', async () => {
    const asked: string[] = [];
    const { agent, model, sent } = setup({
      availability: async () => [],
      book: async () => ({ ok: true, id: 'x', summary: '' }),
      appointments: async (phone) => {
        asked.push(phone);
        return [pending];
      },
    });
    await agent.handle(inbound);
    expect(asked).toEqual([contact]);
    expect(model.requests[0]?.system).toContain('payment link: https://example.com/pago/a1');
    expect(model.requests[0]?.tools.map((tool) => tool.name)).toContain('check_appointments');
    expect(sent).toEqual(['Hola Ana, ya vi tu cita.']);
  });

  it('still answers when the lookup fails', async () => {
    const { agent, model, sent } = setup({
      availability: async () => [],
      book: async () => ({ ok: true, id: 'x', summary: '' }),
      appointments: async () => {
        throw new Error('down');
      },
    });
    await agent.handle(inbound);
    expect(model.requests[0]?.system).toContain('could not be checked right now');
    expect(sent).toHaveLength(1);
  });
});
