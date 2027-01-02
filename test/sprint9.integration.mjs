import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import nextEnv from '@next/env';
import { createClient } from '@supabase/supabase-js';

nextEnv.loadEnvConfig(process.cwd());

const enabled = process.env.RUN_SPRINT9_INTEGRATION === '1';

test('Sprint 9 applications and notices isolate accounts and preserve history', {
  skip: !enabled,
}, async (t) => {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  assert.ok(supabaseUrl && anonKey && serviceKey, 'Supabase integration configuration is required');

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const auth = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const suffix = `sprint9-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const password = `${randomBytes(18).toString('base64url')}!A1`;
  const userIds = [];
  const propertyIds = [];
  const tenancyIds = [];
  const applicationIds = [];
  const noticeIds = [];
  let devServer = null;
  const port = process.env.SPRINT9_TEST_PORT || '3019';
  const apiBase = process.env.SPRINT9_TEST_BASE_URL || `http://127.0.0.1:${port}/api`;

  async function startServer() {
    if (process.env.SPRINT9_TEST_BASE_URL) return;
    const nextBin = path.join(process.cwd(), 'node_modules', 'next', 'dist', 'bin', 'next');
    devServer = spawn(process.execPath, [nextBin, 'dev', '--hostname', '127.0.0.1', '--port', port], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=2048' },
      stdio: 'ignore',
    });
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (devServer.exitCode !== null) throw new Error(`Next dev server exited with ${devServer.exitCode}`);
      try {
        if ((await fetch(`${apiBase}/`)).ok) return;
      } catch {
        await delay(500);
      }
    }
    throw new Error('Sprint 9 integration API did not become ready');
  }

  async function createAccount(label, role) {
    const email = `${suffix}-${label}@example.com`;
    const { data, error } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { name: label },
    });
    assert.ifError(error);
    userIds.push(data.user.id);
    await admin.from('profiles').upsert({ id: data.user.id, email, name: label, role });
    await admin.from('profile_roles').upsert({ user_id: data.user.id, role }, {
      onConflict: 'user_id,role',
      ignoreDuplicates: true,
    });
    await admin.from('user_settings').upsert({
      user_id: data.user.id,
      in_app_notifications: true,
      email_notifications: false,
    }, { onConflict: 'user_id' });
    const login = await auth.auth.signInWithPassword({ email, password });
    assert.ifError(login.error);
    return {
      id: data.user.id,
      email,
      session: login.data.session,
      client: createClient(supabaseUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: `Bearer ${login.data.session.access_token}` } },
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

  t.after(async () => {
    const errors = [];
    if (noticeIds.length) {
      const { error: recipientError } = await admin.from('tenancy_notice_recipients').delete().in('notice_id', noticeIds);
      if (recipientError) errors.push(recipientError.message);
      const { error: ackError } = await admin.from('tenancy_notice_acknowledgements').delete().in('notice_id', noticeIds);
      if (ackError) errors.push(ackError.message);
      const { error: noticeError } = await admin.from('tenancy_notices').delete().in('id', noticeIds);
      if (noticeError) errors.push(noticeError.message);
    }
    if (applicationIds.length) {
      await admin.from('application_history').delete().in('application_id', applicationIds);
      await admin.from('applications').delete().in('id', applicationIds);
    }
    for (const tenancyId of tenancyIds) {
      await admin.from('tenancy_occupants').delete().eq('tenancy_id', tenancyId);
      await admin.from('tenancies').delete().eq('id', tenancyId);
    }
    for (const propertyId of propertyIds) await admin.from('properties').delete().eq('id', propertyId);
    for (const userId of userIds) {
      await admin.from('notifications').delete().in('user_id', [userId]);
      await admin.from('user_settings').delete().eq('user_id', userId);
      await admin.from('profile_roles').delete().eq('user_id', userId);
      await admin.auth.admin.deleteUser(userId);
    }
    if (devServer && devServer.exitCode === null) devServer.kill('SIGTERM');
    assert.deepEqual(errors, []);
  });

  await startServer();

  const landlord = await createAccount('landlord', 'landlord');
  const outsider = await createAccount('outsider-landlord', 'landlord');
  const applicant = await createAccount('applicant', 'tenant');
  const otherTenant = await createAccount('other-tenant', 'tenant');

  const { data: property, error: propertyError } = await admin.from('properties').insert({
    landlord_id: landlord.id,
    name: `${suffix} property`,
    address_line1: 'Sprint 9 test property',
    country: 'GB',
  }).select('id').single();
  assert.ifError(propertyError);
  propertyIds.push(property.id);

  const submitted = await callApi(applicant, 'applications', 'POST', {
    property_id: property.id,
    applicant_email: applicant.email,
    applicant_name: 'Sprint 9 Applicant',
    rent_offer: 950,
    move_in_date: '2027-03-01',
    message: 'Integration test application',
  });
  assert.equal(submitted.response.status, 201);
  applicationIds.push(submitted.body.application.id);
  const directApplication = await admin.from('applications')
    .select('id,applicant_id,landlord_id,property_id,status')
    .eq('id', submitted.body.application.id)
    .single();
  assert.ifError(directApplication.error);
  assert.equal(directApplication.data.landlord_id, landlord.id);

  const directReview = await admin.rpc('sprint9_update_application', {
    p_application_id: submitted.body.application.id,
    p_actor_id: landlord.id,
    p_status: 'under_review',
  });
  assert.ifError(directReview.error);
  const directAuthenticatedRpc = await applicant.client.rpc('sprint9_update_application', {
    p_application_id: submitted.body.application.id,
    p_actor_id: applicant.id,
    p_status: 'under_review',
  });
  assert.ok(directAuthenticatedRpc.error);

  const applicantView = await callApi(applicant, 'applications');
  assert.equal(applicantView.response.status, 200, JSON.stringify(applicantView.body));
  assert.equal(applicantView.body.applications.some((item) => item.id === submitted.body.application.id), true);
  const outsiderView = await callApi(outsider, 'applications');
  assert.equal(outsiderView.body.applications.some((item) => item.id === submitted.body.application.id), false);

  const applicantReference = await callApi(applicant, 'references', 'POST', {
    application_id: submitted.body.application.id,
    provider_email: 'provider@example.com',
    provider_name: 'Sprint 9 Provider',
  });
  assert.equal(applicantReference.response.status, 201);
  const applicantReferences = await callApi(applicant, 'references');
  assert.equal(applicantReferences.response.status, 200);
  assert.equal(applicantReferences.body.references.some((item) => item.application_id === submitted.body.application.id), true);
  const outsiderReferences = await callApi(outsider, 'references');
  assert.equal(outsiderReferences.response.status, 200);
  assert.equal(outsiderReferences.body.references.some((item) => item.application_id === submitted.body.application.id), false);

  const underReview = await callApi(landlord, `applications/${submitted.body.application.id}`, 'PATCH', {
    status: 'under_review',
  });
  assert.equal(underReview.response.status, 200, JSON.stringify(underReview.body));

  const additional = await callApi(landlord, `applications/${submitted.body.application.id}`, 'PATCH', {
    status: 'additional_info_requested',
    additional_information_requested: 'Replacement proof of income',
  });
  assert.equal(additional.response.status, 200);

  const responded = await callApi(applicant, `applications/${submitted.body.application.id}`, 'PATCH', {
    respond_to_request: true,
  });
  assert.equal(responded.body.application.status, 'submitted');

  const approved = await callApi(landlord, `applications/${submitted.body.application.id}`, 'PATCH', {
    status: 'approved',
  });
  assert.equal(approved.body.application.status, 'approved');
  const noTenancyCreated = await admin.from('tenancies').select('id').eq('property_id', property.id);
  assert.equal(noTenancyCreated.data?.length || 0, 0);

  const withdrawal = await callApi(applicant, `applications/${submitted.body.application.id}`, 'PATCH', {
    status: 'withdrawn',
  });
  assert.equal(withdrawal.response.status, 200);

  const { data: tenancy, error: tenancyError } = await admin.from('tenancies').insert({
    property_id: property.id,
    landlord_id: landlord.id,
    tenant_id: applicant.id,
    tenant_email: applicant.email,
    start_date: '2027-03-01',
    rent_amount: 950,
    rent_frequency: 'monthly',
    status: 'active',
  }).select('id').single();
  assert.ifError(tenancyError);
  tenancyIds.push(tenancy.id);
  await admin.from('tenancy_occupants').insert({
    tenancy_id: tenancy.id,
    user_id: applicant.id,
    first_name: 'Sprint',
    last_name: 'Applicant',
    email: applicant.email,
    is_lead: true,
  });

  const notice = await callApi(landlord, 'notices', 'POST', {
    tenancy_id: tenancy.id,
    category: 'Property access arrangements',
    title: 'Test access notice',
    message: 'A focused integration test notice.',
    issue: true,
  });
  assert.equal(notice.response.status, 201);
  noticeIds.push(notice.body.notice.id);

  const tenantNoticeView = await callApi(applicant, 'notices');
  assert.equal(tenantNoticeView.body.notices.some((item) => item.id === notice.body.notice.id), true);
  const otherTenantView = await callApi(otherTenant, 'notices');
  assert.equal(otherTenantView.body.notices.some((item) => item.id === notice.body.notice.id), false);

  const acknowledged = await callApi(applicant, 'notices/acknowledge', 'POST', {
    notice_id: notice.body.notice.id,
  });
  assert.equal(acknowledged.response.status, 200);
  const crossAcknowledgement = await callApi(otherTenant, 'notices/acknowledge', 'POST', {
    notice_id: notice.body.notice.id,
  });
  assert.equal(crossAcknowledgement.response.status, 403);

  const withdraw = await callApi(landlord, `notices/${notice.body.notice.id}`, 'PATCH', {
    action: 'withdraw',
    reason: 'Test cleanup',
  });
  assert.equal(withdraw.response.status, 200);
});
