import writeXlsxFile from 'write-excel-file/node';

import type { WorkbookSheet } from './domain/report-workbook';

/**
 * The only file that imports the spreadsheet library. String cells stay typed as
 * strings, so a Traveller's words that start with `=` are never read as formulas.
 */

export const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export async function workbookToXlsx(sheets: readonly WorkbookSheet[]): Promise<Buffer> {
  return writeXlsxFile(
    sheets.map((s) => ({
      sheet: s.name,
      columns: s.columns.map((c) => ({ width: c.width })),
      stickyRowsCount: 1,
      dateFormat: 'yyyy-mm-dd hh:mm',
      data: [
        s.columns.map((c) => ({ value: c.header, fontWeight: 'bold' as const })),
        ...s.rows.map((row) => [...row]),
      ],
    })),
  ).toBuffer();
}
