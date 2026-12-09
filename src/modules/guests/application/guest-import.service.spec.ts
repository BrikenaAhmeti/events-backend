import { GuestImportService } from './guest-import.service';
import ExcelJS from 'exceljs';
import { MAX_UPLOAD_BYTES } from '../../../common/config/upload-limits';

const csv = (content: string): Express.Multer.File => {
  const buffer = Buffer.from(content);
  return {
    fieldname: 'file',
    originalname: 'guests.csv',
    encoding: '7bit',
    mimetype: 'text/csv',
    size: buffer.length,
    destination: '',
    filename: '',
    path: '',
    buffer,
    stream: null as never,
  };
};

describe('GuestImportService', () => {
  const service = new GuestImportService();

  it('maps common column aliases and normalizes emails', async () => {
    const preview = await service.preview(
      csv('Guest Name,E-mail,Organisation\nAvery Stone,AVERY@example.test,Juniper Works'),
    );
    expect(preview.summary).toEqual({ total: 1, valid: 1, invalid: 0, duplicates: 0 });
    expect(preview.validRows[0]).toMatchObject({
      fullName: 'Avery Stone',
      email: 'avery@example.test',
      company: 'Juniper Works',
    });
  });

  it('keeps seat and hotel room assignments from an uploaded guest list', async () => {
    const preview = await service.preview(
      csv('Guest Name,E-mail,Seat Number,Hotel Room\nAvery Stone,avery@example.test,B12,406'),
    );
    expect(preview.validRows[0]).toMatchObject({ seatNumber: 'B12', hotelRoom: '406' });
  });

  it('imports numbers provided for WhatsApp and validates their country codes', async () => {
    const preview = await service.preview(csv([
      'Name,Email,Phone,WhatsApp number',
      'Avery Stone,avery@example.test,020 7555 0101,+44 7700 900123',
      'Morgan Reed,morgan@example.test,+44 7700 900124,',
      'Casey Rivers,casey@example.test,,07700 900125',
    ].join('\n')));
    expect(preview.validRows[0]).toMatchObject({ phone: '020 7555 0101', whatsappNumber: '+44 7700 900123' });
    expect(preview.validRows[1]?.whatsappNumber).toBeUndefined();
    expect(preview.invalidRows[0]?.errors).toContain('Enter a WhatsApp number with its international country code.');
  });

  it('detects duplicate and invalid rows before confirmation', async () => {
    const preview = await service.preview(
      csv(
        'Name,Email\nAvery Stone,avery@example.test\nAvery Stone,avery@example.test\nMissing Email,invalid',
      ),
    );
    expect(preview.summary).toEqual({ total: 3, valid: 1, invalid: 1, duplicates: 1 });
    expect(preview.rows).toHaveLength(3);
    expect(preview.rows[0]?.row).toBe(2);
    expect(preview.rows[0]?.data.email).toBe('avery@example.test');
    expect(preview.rows[0]?.duplicate).toBe(false);
    expect(preview.rows[1]?.row).toBe(3);
    expect(preview.rows[1]?.duplicate).toBe(true);
    expect(preview.rows[2]?.row).toBe(4);
    expect(preview.rows[2]?.values.Email).toBe('invalid');
    expect(preview.rows[2]?.errors.length).toBeGreaterThan(0);
  });

  it('rejects guest lists above the deployed upload limit', async () => {
    const oversized = csv('Name,Email\nAvery Stone,avery@example.test');
    oversized.size = MAX_UPLOAD_BYTES + 1;
    await expect(service.preview(oversized)).rejects.toMatchObject({
      code: 'FILE_TOO_LARGE',
      message: 'Guest list files must be 20 MB or smaller.',
    });
  });

  it('asks for smaller batches when a preview would exceed the function response budget', async () => {
    const rows = Array.from({ length: 550 }, (_, index) =>
      `Guest ${index},guest${index}@example.test,${'a'.repeat(4_000)}`);
    await expect(service.preview(csv(`Name,Email,Notes\n${rows.join('\n')}`)))
      .rejects.toMatchObject({ code: 'IMPORT_PREVIEW_TOO_LARGE' });
  });

  it('parses a bounded XLSX guest list', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Guests').addRows([
      ['Name', 'Email'],
      ['Morgan Reed', 'morgan@example.test'],
    ]);
    const content = Buffer.from(await workbook.xlsx.writeBuffer());
    const preview = await service.preview({
      ...csv(''),
      originalname: 'guests.xlsx',
      mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size: content.length,
      buffer: content,
    });
    expect(preview.validRows).toEqual([
      expect.objectContaining({ fullName: 'Morgan Reed', email: 'morgan@example.test' }),
    ]);
  });

  it('rejects oversized spreadsheets instead of silently dropping guests', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Guests');
    sheet.addRow(['Name', 'Email']);
    for (let index = 0; index < 5_001; index += 1)
      sheet.addRow([`Guest ${index}`, `guest${index}@example.test`]);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    await expect(service.preview({
      ...csv(''), originalname: 'guests.xlsx', buffer, size: buffer.length,
      mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })).rejects.toMatchObject({ code: 'IMPORT_ROW_LIMIT_EXCEEDED' });
  });
});
