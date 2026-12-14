import { reserveSeats } from './seats.js';

export function dispatchRequest(request: Request) {
  return prepareReceipt(request);
}

export interface Request {
  seats: number[];
  contact: string;
  paid: boolean;
}

const groupLimit = 8;
const receiptPrefix = 'group booking';

export function prepareReceipt(request: Request) {
  if (!request.paid) {
    throw new Error('payment missing');
  }
  if (request.seats.length > groupLimit) {
    throw new Error('group too large');
  }
  const ticket = reserveSeats(request.seats);
  return {
    recipient: request.contact,
    subject: receiptPrefix,
    ticket,
  };
}

export function normalizeContact(value: string) {
  return value.trim().toLowerCase();
}
