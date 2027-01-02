import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import nextEnv from '@next/env';
import { createClient } from '@supabase/supabase-js';

nextEnv.loadEnvConfig(process.cwd());
const enabled = process.env.RUN_AGREEMENTS_INTEGRATION === '1';

test('agreement drafts, multi-occupant signing, immutable completion, history, and isolation', { skip: !enabled }, async (t) => {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  assert.ok(supabaseUrl && anonKey && serviceKey, 'Supabase integration configuration is required');

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const auth = createClient(supabaseUrl, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const suffix = `agreements-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const password = `${randomBytes(18).toString('base64url')}!A1`;
  const users = [];
  const propertyIds = [];
  const tenancyIds = [];
  const contractIds = [];
  const storagePaths = [];
  let server = null;
  const port = process.env.AGREEMENTS_TEST_PORT || '3018';
  const apiBase = process.env.AGREEMENTS_TEST_BASE_URL || `http://127.0.0.1:${port}/api`;

  async function startServer() {
    if (process.env.AGREEMENTS_TEST_BASE_URL) return;
    const nextBin = path.join(process.cwd(), 'node_modules', 'next', 'dist', 'bin', 'next');
    server = spawn(process.execPath, [nextBin, 'dev', '--hostname', '127.0.0.1', '--port', port], {
      cwd: process.cwd(), env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=2048' }, stdio: 'ignore',
    });
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (server.exitCode !== null) throw new Error(`Next dev server exited with ${server.exitCode}`);
      try { if ((await fetch(`${apiBase}/`)).ok) return; } catch { await delay(500); }
    }
    throw new Error('Agreement integration API did not become ready');
  }

  async function createAccount(label, role) {
    const email = `${suffix}-${label}@example.com`;
    const { data, error } = await admin.auth.admin.createUser({
      email, password, email_confirm: true, user_metadata: { name: label },
    });
    assert.ifError(error);
    users.push(data.user.id);
    for (const [table, row, conflict] of [
      ['profiles', { id: data.user.id, email, name: label, role }, 'id'],
      ['profile_roles', { user_id: data.user.id, role }, 'user_id,role'],
      ['user_settings', { user_id: data.user.id, in_app_notifications: true, email_notifications: false }, 'user_id'],
    ]) {
      const { error: writeError } = await admin.from(table).upsert(row, { onConflict: conflict, ignoreDuplicates: table === 'profile_roles' });
      assert.ifError(writeError);
    }
    const { data: login, error: loginError } = await auth.auth.signInWithPassword({ email, password });
    assert.ifError(loginError);
    return {
      id: data.user.id, email, session: login.session,
      client: createClient(supabaseUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: `Bearer ${login.session.access_token}` } },
      }),
    };
  }

  async function callApi(account, route, method = 'GET', body) {
    const response = await fetch(`${apiBase}/${route}`, {
      method,
      headers: {
        authorization: `Bearer ${account.session.access_token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(45000),
    });
    return { response, body: await response.json() };
  }

  async function createTenancy(landlord, tenants, label) {
    const { data: property, error: propertyError } = await admin.from('properties').insert({
      landlord_id: landlord.id, name: `${suffix}-${label}`, address_line1: `${label} Agreement Road`, country: 'GB',
    }).select('id').single();
    assert.ifError(propertyError);
    propertyIds.push(property.id);
    const { data: tenancy, error: tenancyError } = await admin.from('tenancies').insert({
      landlord_id: landlord.id, property_id: property.id, tenant_id: tenants[0].id,
      start_date: '2026-01-01', end_date: null, rent_amount: 900, rent_frequency: 'monthly',
      scope: 'standalone', status: 'active',
    }).select('id').single();
    assert.ifError(tenancyError);
    tenancyIds.push(tenancy.id);
    for (let index = 0; index < tenants.length; index += 1) {
      const tenant = tenants[index];
      const { error } = await admin.from('tenancy_occupants').insert({
        tenancy_id: tenancy.id, user_id: tenant.id, first_name: tenant.email.split('@')[0],
        last_name: 'Tenant', email: tenant.email, is_lead: index === 0,
      });
      assert.ifError(error);
    }
    return tenancy.id;
  }

  t.after(async () => {
    const errors = [];
    if (storagePaths.length) {
      const { error } = await admin.storage.from('contracts').remove(storagePaths);
      if (error) errors.push(`storage: ${error.message}`);
    }
    if (users.length) {
      const { error } = await admin.from('notifications').delete().in('user_id', users);
      if (error) errors.push(`notifications: ${error.message}`);
    }
    for (const contractId of [...contractIds].reverse()) {
      for (const table of ['contract_signatures', 'contract_audit_events', 'contract_versions']) {
        const { error } = await admin.from(table).delete().eq('contract_id', contractId);
        if (error) errors.push(`${table}: ${error.message}`);
      }
      const { error } = await admin.from('contracts').delete().eq('id', contractId);
      if (error) errors.push(`contracts: ${error.message}`);
    }
    for (const tenancyId of tenancyIds) {
      const { error: occupantError } = await admin.from('tenancy_occupants').delete().eq('tenancy_id', tenancyId);
      if (occupantError) errors.push(`occupants: ${occupantError.message}`);
      const { error } = await admin.from('tenancies').delete().eq('id', tenancyId);
      if (error) errors.push(`tenancy: ${error.message}`);
    }
    for (const propertyId of propertyIds) {
      const { error } = await admin.from('properties').delete().eq('id', propertyId);
      if (error) errors.push(`property: ${error.message}`);
    }
    for (const userId of users) {
      for (const table of ['user_settings', 'profile_roles']) {
        const { error } = await admin.from(table).delete().eq(table === 'user_settings' ? 'user_id' : 'user_id', userId);
        if (error) errors.push(`${table}: ${error.message}`);
      }
      const { error } = await admin.auth.admin.deleteUser(userId);
      if (error) errors.push(`account: ${error.message}`);
    }
    if (server && server.exitCode === null) server.kill('SIGTERM');
    assert.deepEqual(errors, [], `Agreement integration cleanup failed: ${errors.join('; ')}`);
  });

  await startServer();
  const landlord = await createAccount('landlord', 'landlord');
  const tenantOne = await createAccount('tenant-one', 'tenant');
  const tenantTwo = await createAccount('tenant-two', 'tenant');
  const unrelatedTenant = await createAccount('unrelated-tenant', 'tenant');
  const otherLandlord = await createAccount('other-landlord', 'landlord');
  const tenancyId = await createTenancy(landlord, [tenantOne, tenantTwo], 'multi-occupant');

  const created = await callApi(landlord, 'contracts/generate', 'POST', { tenancy_id: tenancyId });
  assert.equal(created.response.status, 200, JSON.stringify(created.body));
  const firstContract = created.body.contract;
  contractIds.push(firstContract.id);
  assert.match(firstContract.draft_text, /landlord is responsible for checking/i);
  const saved = await callApi(landlord, `contracts/${firstContract.id}`, 'PATCH', {
    status: 'landlord_review',
    draft_text: `${firstContract.draft_text}\n\nAdditional agreed condition: maintain the garden.`,
  });
  assert.equal(saved.response.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.contract.status, 'landlord_review');
  const reopenedDrafts = await callApi(landlord, 'contracts');
  assert.equal(reopenedDrafts.response.status, 200);
  assert.equal(reopenedDrafts.body.contracts.find((row) => row.id === firstContract.id).draft_text, saved.body.contract.draft_text);
  const draftVisibleToTenant = await callApi(tenantOne, `contracts?tenancy_id=${tenancyId}`);
  assert.deepEqual(draftVisibleToTenant.body.contracts, []);
  const directDraftRows = await tenantOne.client.from('contracts').select('id').eq('id', firstContract.id);
  assert.ifError(directDraftRows.error);
  assert.deepEqual(directDraftRows.data, []);
  const landlordDraftRows = await landlord.client.from('contracts').select('id').eq('id', firstContract.id);
  assert.ifError(landlordDraftRows.error);
  assert.deepEqual(landlordDraftRows.data.map((row) => row.id), [firstContract.id]);

  const issued = await callApi(landlord, `contracts/${firstContract.id}`, 'PATCH', { action: 'issue' });
  assert.equal(issued.response.status, 200, JSON.stringify(issued.body));
  for (const tenant of [tenantOne, tenantTwo]) {
    const { data: issueNotifications, error: notificationError } = await admin.from('notifications')
      .select('id').eq('user_id', tenant.id)
      .eq('event_key', `agreement_issued:${firstContract.id}:${issued.body.contract.version}:${tenant.id}`);
    assert.ifError(notificationError);
    assert.equal(issueNotifications.length, 1);
  }
  const duplicateIssue = await callApi(landlord, `contracts/${firstContract.id}`, 'PATCH', { action: 'issue' });
  assert.equal(duplicateIssue.response.status, 409);
  const tenantList = await callApi(tenantOne, `contracts?tenancy_id=${tenancyId}`);
  assert.equal(tenantList.response.status, 200);
  assert.equal(tenantList.body.contracts.length, 1);
  assert.match(tenantList.body.contracts[0].issued_content.text, /maintain the garden/);
  assert.equal(tenantList.body.contracts[0].signatures.filter((row) => row.signer_role === 'tenant').length, 2);
  const directIssuedRows = await tenantOne.client.from('contracts').select('id,status').eq('id', firstContract.id);
  assert.ifError(directIssuedRows.error);
  assert.equal(directIssuedRows.data[0]?.status, 'issued');
  const unrelatedDirectRows = await unrelatedTenant.client.from('contracts').select('id').eq('id', firstContract.id);
  assert.ifError(unrelatedDirectRows.error);
  assert.deepEqual(unrelatedDirectRows.data, []);
  const directDraftVersions = await tenantOne.client.from('contract_versions').select('version').eq('contract_id', firstContract.id);
  assert.ifError(directDraftVersions.error);
  assert.ok(directDraftVersions.data.every((row) => row.version !== firstContract.version));

  const unrelatedList = await callApi(unrelatedTenant, `contracts?tenancy_id=${tenancyId}`);
  assert.equal(unrelatedList.response.status, 404);
  const crossLandlordCreate = await callApi(otherLandlord, 'contracts/generate', 'POST', { tenancy_id: tenancyId });
  assert.equal(crossLandlordCreate.response.status, 403);
  const unauthorizedSign = await callApi(unrelatedTenant, `contracts/${firstContract.id}`, 'PATCH', {
    action: 'tenant_sign', signature_name: 'Not Linked', signature_consent: true,
  });
  assert.equal(unauthorizedSign.response.status, 403);

  const signOne = await callApi(tenantOne, `contracts/${firstContract.id}`, 'PATCH', {
    action: 'tenant_sign', signature_name: 'Tenant One', signature_consent: true,
  });
  assert.equal(signOne.response.status, 200, JSON.stringify(signOne.body));
  assert.equal(signOne.body.contract.status, 'partially_signed');
  const duplicateSign = await callApi(tenantOne, `contracts/${firstContract.id}`, 'PATCH', {
    action: 'tenant_sign', signature_name: 'Tenant One', signature_consent: true,
  });
  assert.equal(duplicateSign.response.status, 409);
  const earlyCountersign = await callApi(landlord, `contracts/${firstContract.id}`, 'PATCH', {
    action: 'landlord_countersign', signature_name: 'Landlord', signature_consent: true,
  });
  assert.equal(earlyCountersign.response.status, 409);
  const signTwo = await callApi(tenantTwo, `contracts/${firstContract.id}`, 'PATCH', {
    action: 'tenant_sign', signature_name: 'Tenant Two', signature_consent: true,
  });
  assert.equal(signTwo.response.status, 200, JSON.stringify(signTwo.body));
  assert.equal(signTwo.body.contract.status, 'tenant_signed');

  const countersigned = await callApi(landlord, `contracts/${firstContract.id}`, 'PATCH', {
    action: 'landlord_countersign', signature_name: 'Landlord', signature_consent: true,
  });
  assert.equal(countersigned.response.status, 200, JSON.stringify(countersigned.body));
  assert.equal(countersigned.body.contract.status, 'countersigned');
  storagePaths.push(countersigned.body.contract.signed_file_path);
  const completedTenantList = await callApi(tenantTwo, `contracts?tenancy_id=${tenancyId}`);
  const completed = completedTenantList.body.contracts.find((row) => row.id === firstContract.id);
  assert.ok(completed?.signed_file_url);
  assert.deepEqual(new Set(completed.signatures.filter((row) => row.signer_role === 'tenant').map((row) => row.signature_name)), new Set(['Tenant One', 'Tenant Two']));
  assert.ok(completed.signatures.some((row) => row.signer_role === 'landlord' && row.signature_name === 'Landlord' && row.signature_consent));
  const signedDownload = await fetch(completed.signed_file_url);
  assert.equal(signedDownload.status, 200);
  assert.match(signedDownload.headers.get('content-type'), /application\/pdf/);
  const unrelatedStorageRead = await unrelatedTenant.client.storage.from('contracts').download(completed.signed_file_path);
  assert.ok(unrelatedStorageRead.error, 'Unrelated tenant must not directly read the private agreement object');
  for (const tenant of [tenantOne, tenantTwo]) {
    for (const eventType of ['agreement_countersigned', 'agreement_completed']) {
      const { data: notices, error: noticeError } = await admin.from('notifications').select('id')
        .eq('user_id', tenant.id).eq('type', eventType)
        .eq('event_key', `${eventType}:${firstContract.id}:${completed.version}:${tenant.id}`);
      assert.ifError(noticeError);
      assert.equal(notices.length, 1);
    }
  }
  const immutableChange = await admin.from('contracts').update({ raw_text: 'overwritten' }).eq('id', firstContract.id);
  assert.ok(immutableChange.error, 'Issued agreement text must be immutable');

  const revision = await callApi(landlord, `contracts/${firstContract.id}`, 'PATCH', {
    action: 'revise', draft_text: `${completed.issued_content.text}\n\nRevised by landlord.`,
  });
  assert.equal(revision.response.status, 200, JSON.stringify(revision.body));
  const revisedContract = revision.body.contract;
  contractIds.push(revisedContract.id);
  assert.equal(revisedContract.parent_contract_id, firstContract.id);
  assert.equal(revisedContract.status, 'draft');
  assert.equal((await callApi(tenantOne, `contracts?tenancy_id=${tenancyId}`)).body.contracts.length, 1);

  const declineDraft = await callApi(landlord, 'contracts/generate', 'POST', { tenancy_id: tenancyId });
  assert.equal(declineDraft.response.status, 200, JSON.stringify(declineDraft.body));
  contractIds.push(declineDraft.body.contract.id);
  const issueDeclineDraft = await callApi(landlord, `contracts/${declineDraft.body.contract.id}`, 'PATCH', { action: 'issue' });
  assert.equal(issueDeclineDraft.response.status, 200);
  const declined = await callApi(tenantOne, `contracts/${declineDraft.body.contract.id}`, 'PATCH', {
    action: 'tenant_decline', decline_reason: 'Please correct the payment date.',
  });
  assert.equal(declined.response.status, 200, JSON.stringify(declined.body));
  assert.equal(declined.body.contract.status, 'declined');
  assert.equal(declined.body.contract.decline_reason, 'Please correct the payment date.');
  const landlordList = await callApi(landlord, 'contracts');
  assert.equal(landlordList.response.status, 200);
  assert.ok(landlordList.body.contracts.some((row) => row.id === declineDraft.body.contract.id
    && row.signatures.some((signature) => signature.status === 'declined' && signature.decline_reason === 'Please correct the payment date.')));
});
