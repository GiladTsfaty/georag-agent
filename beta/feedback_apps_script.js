// ARGUS beta feedback: a Google Apps Script that adds one row per note to the sheet it belongs to.
// Setup (about 5 minutes): new Google Sheet -> Extensions -> Apps Script -> paste this file -> Deploy -> New deployment
// -> type "Web app", Execute as "Me", Who has access "Anyone" -> Deploy -> copy the web app URL into the Modal
// secret "argus-beta" as FEEDBACK_URL.
// The sheet stops at MAX_ROWS notes and answers "full", so it can never grow without bound.

/** @OnlyCurrentDoc */   // Google asks for access to this one sheet only, not to all of the owner's sheets

const MAX_ROWS = 2000;
const HEADER = ['time (UTC)', 'rating', 'comment', 'question', 'answer start', 'mode', 'model'];

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
    if (sheet.getLastRow() === 0) sheet.appendRow(HEADER);
    if (sheet.getLastRow() > MAX_ROWS) return ContentService.createTextOutput('full');
    const d = JSON.parse(e.postData.contents || '{}');
    const cell = (v, n) => {
      const s = String(v || '').slice(0, n);
      return /^[=+\-@]/.test(s) ? "'" + s : s;   // never let a note become a spreadsheet formula
    };
    sheet.appendRow([cell(d.time, 20), cell(d.rating, 4), cell(d.comment, 1000), cell(d.question, 500),
      cell(d.answer_start, 300), cell(d.mode, 10), cell(d.model, 100)]);
    return ContentService.createTextOutput('ok');
  } finally {
    lock.releaseLock();
  }
}
