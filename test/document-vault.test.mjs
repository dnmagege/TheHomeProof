import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DOCUMENT_CATEGORIES,
  MAX_DOCUMENT_SIZE_ERROR,
  MAX_DOCUMENT_SIZE_BYTES,
  isDocumentCategory,
  sanitizeOriginalFilename,
  validateDocumentUpload,
} from '../lib/documentVault.mjs';

test('allows expected categories while retaining legacy document categories', () => {
  assert.ok(DOCUMENT_CATEGORIES.includes('gas_safety'));
  assert.equal(isDocumentCategory('id_card'), true);
  assert.equal(isDocumentCategory('unrelated_category'), false);
});

test('sanitizes original filenames and removes path components and control characters', () => {
  assert.equal(sanitizeOriginalFilename('../../private\\report\u0000.pdf'), 'report.pdf');
  assert.equal(sanitizeOriginalFilename(''), 'document');
  assert.equal(sanitizeOriginalFilename('a'.repeat(300)).length, 255);
});

test('validates document file size, declared MIME type, and actual signatures', () => {
  assert.equal(MAX_DOCUMENT_SIZE_ERROR, 'The file exceeds the maximum upload size of 20 MB. Please choose a smaller file.');
  const validPdf = new TextEncoder().encode('%PDF-1.7\nfile');
  assert.equal(validateDocumentUpload({
    mimeType: 'application/pdf',
    size: validPdf.length,
    bytes: validPdf,
  }), null);
  assert.match(validateDocumentUpload({
    mimeType: 'application/pdf',
    size: validPdf.length,
    bytes: new TextEncoder().encode('not a pdf!!!!'),
  }), /contents do not match/);
  assert.match(validateDocumentUpload({
    mimeType: 'application/x-msdownload',
    size: 2,
    bytes: new Uint8Array([77, 90]),
  }), /Supported file types/);
  assert.match(validateDocumentUpload({
    mimeType: 'text/plain',
    size: 2,
    bytes: new Uint8Array([0xff, 0xff]),
  }), /valid UTF-8/);
  assert.match(validateDocumentUpload({
    mimeType: 'text/plain',
    size: MAX_DOCUMENT_SIZE_BYTES + 1,
    bytes: new Uint8Array(0),
  }), /20 MB/);
});
