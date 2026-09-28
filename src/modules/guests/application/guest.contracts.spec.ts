import { validChatGuests } from './guest.contracts';

describe('validChatGuests', () => {
  it('keeps guests with optional null fields and private assignments from extracted documents', () => {
    const result = validChatGuests([{
      fullName: 'Avery Stone', email: 'AVERY@example.test', company: null,
      guestGroup: null, notes: null, seatNumber: 'B12', hotelRoom: '406',
    }]);

    expect(result.missingEmails).toEqual([]);
    expect(result.guests).toEqual([{
      fullName: 'Avery Stone', email: 'avery@example.test',
      seatNumber: 'B12', hotelRoom: '406',
    }]);
  });
});
