import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  APPLICATION_STATUSES,
  NOTICE_CATEGORIES,
  isApplicationStatusAllowed,
  isNoticeCategoryAllowed,
  canLandlordEditNotice,
} from '../lib/sprint9Workflow.mjs';

test('Sprint 9 application statuses are explicit and reject unknown states', () => {
  for (const status of APPLICATION_STATUSES) assert.equal(isApplicationStatusAllowed(status), true);
  assert.equal(isApplicationStatusAllowed('declined'), false);
  assert.equal(isApplicationStatusAllowed('active_tenancy'), false);
});

test('Sprint 9 notice categories and immutable issued content are enforced', () => {
  for (const category of NOTICE_CATEGORIES) assert.equal(isNoticeCategoryAllowed(category), true);
  assert.equal(isNoticeCategoryAllowed('Formal legal notice'), false);
  assert.equal(canLandlordEditNotice('draft'), true);
  assert.equal(canLandlordEditNotice('issued'), false);
  assert.equal(canLandlordEditNotice('withdrawn'), false);
});

test('Sprint 9 migration preserves data and creates application and notice isolation tables', () => {
  const migration = fs.readFileSync(new URL('../supabase_sprint9_applications_notices.sql', import.meta.url), 'utf8');
  assert.match(migration, /application_history/);
  assert.match(migration, /tenancy_notices/);
  assert.match(migration, /tenancy_notice_recipients/);
  assert.match(migration, /tenancy_notice_acknowledgements/);
  assert.match(migration, /applications_one_active_per_property_applicant/);
  assert.match(migration, /application_id uuid/);
  assert.match(migration, /replacement_of uuid/);
});
