export const MAX_DOCUMENT_SIZE_BYTES = 20 * 1024 * 1024;
export const MAX_DOCUMENT_SIZE_ERROR = 'The file exceeds the maximum upload size of 20 MB. Please choose a smaller file.';

export const DOCUMENT_CATEGORIES = [
  'tenancy_agreement',
  'property_certificate',
  'gas_safety',
  'electrical_safety',
  'epc',
  'inventory_report',
  'inspection_report',
  'rent_evidence',
  'deposit_document',
  'tenant_identification',
  'employment_income',
  'reference',
  'maintenance',
  'other',
];

export const LEGACY_DOCUMENT_CATEGORIES = ['id_card', 'income_proof', 'certificate'];

const MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'text/plain',
]);

export function sanitizeOriginalFilename(value) {
  const filename = String(value || '').split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 255);
  return filename && filename !== '.' && filename !== '..' ? filename : 'document';
}

export function validateDocumentUpload({ mimeType, size, bytes }) {
  const normalizedType = String(mimeType || '').toLowerCase().split(';')[0].trim();
  if (!MIME_TYPES.has(normalizedType)) {
    return 'Supported file types are PDF, JPEG, PNG, WebP, and plain text.';
  }
  if (!Number.isSafeInteger(Number(size)) || Number(size) <= 0 || Number(size) > MAX_DOCUMENT_SIZE_BYTES) {
    return 'Files must be between 1 byte and 20 MB.';
  }

  const content = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (content.length !== Number(size)) return 'Uploaded file size does not match its stored metadata.';

  const ascii = (start, end) => String.fromCharCode(...content.subarray(start, end));
  if (normalizedType === 'application/pdf' && ascii(0, 5) !== '%PDF-') {
    return 'File contents do not match the declared PDF type.';
  }
  if (normalizedType === 'image/jpeg' && !(content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff)) {
    return 'File contents do not match the declared JPEG type.';
  }
  if (normalizedType === 'image/png' && content.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    return 'File contents do not match the declared PNG type.';
  }
  if (normalizedType === 'image/webp'
    && (ascii(0, 4) !== 'RIFF' || ascii(8, 12) !== 'WEBP')) {
    return 'File contents do not match the declared WebP type.';
  }
  if (normalizedType === 'text/plain') {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(content);
      if (text.includes('\0')) return 'Plain text files cannot contain binary data.';
    } catch {
      return 'Plain text files must use valid UTF-8 encoding.';
    }
  }
  return null;
}

export function isDocumentCategory(value) {
  return DOCUMENT_CATEGORIES.includes(value) || LEGACY_DOCUMENT_CATEGORIES.includes(value);
}
