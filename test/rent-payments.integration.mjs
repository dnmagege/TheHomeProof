import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import nextEnv from '@next/env';
import { createClient } from '@supabase/supabase-js';

nextEnv.loadEnvConfig(process.cwd());

const enabled = process.env.RUN_RENT_INTEGRATION === '1';

test('rent evidence, ledger approval, deposit transactions, RLS, and storage isolation', {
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
  const suffix = `rent-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const password = `${randomBytes(18).toString('base64url')}!A1`;
  const userIds = [];
  const propertyIds = [];
  const tenancyIds = [];
  const paymentIds = [];
  const proofPaths = [];
  const receiptPaths = [];
  let devServer = null;
  const port = process.env.RENT_TEST_PORT || '3016';
  const apiBase = process.env.RENT_TEST_BASE_URL || `http://127.0.0.1:${port}/api`;
  const currentMonth = new Date().toISOString().slice(0, 7);
  const rentPeriod = `${currentMonth}-01`;
  const startDate = rentPeriod;

  async function startServer() {
    if (process.env.RENT_TEST_BASE_URL) return;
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
        const response = await fetch(`${apiBase}/`);
        if (response.ok) return;
      } catch {
        await delay(500);
      }
    }
    throw new Error('Rent payment integration API did not become ready');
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
    const { error: profileError } = await admin.from('profiles').upsert({
      id: data.user.id,
      email,
      name: label,
      role,
    }, { onConflict: 'id' });
    assert.ifError(profileError);
    const { error: roleError } = await admin.from('profile_roles').upsert({
      user_id: data.user.id,
      role,
    }, { onConflict: 'user_id,role', ignoreDuplicates: true });
    assert.ifError(roleError);
    const { error: settingsError } = await admin.from('user_settings').upsert({
      user_id: data.user.id,
      in_app_notifications: true,
      email_notifications: false,
    }, { onConflict: 'user_id' });
    assert.ifError(settingsError);
    const { data: login, error: loginError } = await auth.auth.signInWithPassword({ email, password });
    assert.ifError(loginError);
    return {
      id: data.user.id,
      email,
      session: login.session,
      client: createClient(supabaseUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: `Bearer ${login.session.access_token}` } },
      }),
    };
  }

  async function callApi(account, route, method = 'GET', body) {
    let response;
    try {
      response = await fetch(`${apiBase}/${route}`, {
        method,
        headers: {
          authorization: `Bearer ${account.session.access_token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(45000),
      });
    } catch (error) {
      throw new Error(`Rent API ${method} ${route} failed: ${error.message}`);
    }
    return { response, body: await response.json() };
  }

  async function createProperty(landlord, label) {
    const { data, error } = await admin.from('properties').insert({
      landlord_id: landlord.id,
      name: `${suffix} ${label}`,
      address_line1: `${suffix} ${label}`,
      country: 'GB',
    }).select('id').single();
    assert.ifError(error);
    propertyIds.push(data.id);
    return data.id;
  }

  async function createTenancy(landlord, propertyId, occupants, depositAmount, tenancyStartDate = startDate) {
    const { data, error } = await admin.from('tenancies').insert({
      property_id: propertyId,
      landlord_id: landlord.id,
      tenant_id: occupants[0].id,
      start_date: tenancyStartDate,
      rent_amount: 1000,
      rent_frequency: 'monthly',
      rent_due_day: 1,
      deposit_amount: depositAmount,
      status: 'active',
    }).select('id').single();
    assert.ifError(error);
    tenancyIds.push(data.id);
    for (let index = 0; index < occupants.length; index += 1) {
      const occupant = occupants[index];
      const { error: occupantError } = await admin.from('tenancy_occupants').insert({
        tenancy_id: data.id,
        user_id: occupant.id,
        first_name: occupant.email.split('@')[0],
        last_name: 'Tenant',
        email: occupant.email,
        is_lead: index === 0,
      });
      assert.ifError(occupantError);
    }
    return data.id;
  }

  t.after(async () => {
    const errors = [];
    if (paymentIds.length) {
      const { error } = await admin.from('payment_review_history').delete().in('payment_id', paymentIds);
      if (error) errors.push(`payment review history: ${error.message}`);
      const { error: paymentError } = await admin.from('payments').delete().in('id', paymentIds);
      if (paymentError) errors.push(`payments: ${paymentError.message}`);
    }
    for (const tenancyId of tenancyIds) {
      const { error } = await admin.from('deposit_transactions').delete().eq('tenancy_id', tenancyId);
      if (error) errors.push(`deposit transactions: ${error.message}`);
    }
    if (userIds.length) {
      const { error } = await admin.from('notifications').delete().in('user_id', userIds);
      if (error) errors.push(`notifications: ${error.message}`);
    }
    if (proofPaths.length) {
      const { error } = await admin.storage.from('payment-evidence').remove(proofPaths);
      if (error) errors.push(`payment evidence storage: ${error.message}`);
    }
    if (receiptPaths.length) {
      const { error } = await admin.storage.from('receipts').remove(receiptPaths);
      if (error) errors.push(`receipt storage: ${error.message}`);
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
    for (const userId of userIds) {
      const { error: settingsError } = await admin.from('user_settings').delete().eq('user_id', userId);
      if (settingsError) errors.push(`settings: ${settingsError.message}`);
      const { error: roleError } = await admin.from('profile_roles').delete().eq('user_id', userId);
      if (roleError) errors.push(`roles: ${roleError.message}`);
      const { error } = await admin.auth.admin.deleteUser(userId);
      if (error) errors.push(`account: ${error.message}`);
    }
    if (devServer && devServer.exitCode === null) devServer.kill('SIGTERM');
    assert.deepEqual(errors, [], `Rent payment integration cleanup failed: ${errors.join('; ')}`);
  });

  await startServer();

  const landlord = await createAccount('landlord', 'landlord');
  const otherLandlord = await createAccount('other-landlord', 'landlord');
  const tenant = await createAccount('tenant', 'tenant');
  const coTenant = await createAccount('co-tenant', 'tenant');
  const unrelatedTenant = await createAccount('unrelated-tenant', 'tenant');
  const property = await createProperty(landlord, 'property');
  const otherProperty = await createProperty(otherLandlord, 'other-property');
  const tenantOtherProperty = await createProperty(otherLandlord, 'tenant-other-property');
  const tenancy = await createTenancy(landlord, property, [tenant, coTenant], 1200);
  const otherTenancy = await createTenancy(otherLandlord, otherProperty, [unrelatedTenant], 700);
  const tenantOtherTenancy = await createTenancy(otherLandlord, tenantOtherProperty, [tenant], 500);
  const malformedProofPath = `${tenant.id}/${randomUUID()}-malformed.pdf`;
  const { error: malformedUploadError } = await tenant.client.storage.from('payment-evidence')
    .upload(malformedProofPath, Buffer.from('not actually a pdf'), {
      contentType: 'application/pdf',
      upsert: false,
    });
  assert.ifError(malformedUploadError);
  proofPaths.push(malformedProofPath);
  const rejectedMalformedFile = await callApi(tenant, 'payments', 'POST', {
    tenancy_id: tenancy,
    amount: 600,
    rent_period: rentPeriod,
    proof_text: 'Invalid signature fixture',
    proof_path: malformedProofPath,
    idempotency_key: randomUUID(),
  });
  assert.equal(rejectedMalformedFile.response.status, 400);
  const foreignUpload = await tenant.client.storage.from('payment-evidence')
    .upload(`${coTenant.id}/${randomUUID()}.pdf`, Buffer.from('%PDF-1.7\nforeign'), {
      contentType: 'application/pdf',
      upsert: false,
    });
  assert.ok(foreignUpload.error);

  const proofPath = `${tenant.id}/${randomUUID()}.pdf`;
  const { error: uploadError } = await tenant.client.storage.from('payment-evidence')
    .upload(proofPath, Buffer.from('%PDF-1.7\nRent evidence fixture'), {
      contentType: 'application/pdf',
      upsert: false,
    });
  assert.ifError(uploadError);
  proofPaths.push(proofPath);

  const idempotencyKey = randomUUID();
  const submitted = await callApi(tenant, 'payments', 'POST', {
    tenancy_id: tenancy,
    amount: 600,
    rent_period: rentPeriod,
    proof_text: 'Transfer made for this rent period',
    proof_path: proofPath,
    idempotency_key: idempotencyKey,
  });
  assert.equal(submitted.response.status, 201, JSON.stringify(submitted.body));
  const firstPaymentId = submitted.body.payment.id;
  paymentIds.push(firstPaymentId);
  assert.equal(submitted.body.payment.status, 'pending');
  assert.equal(submitted.body.payment.proof_path, undefined);
  assert.ok(submitted.body.payment.proof_file_url);

  const duplicate = await callApi(tenant, 'payments', 'POST', {
    tenancy_id: tenancy,
    amount: 600,
    rent_period: rentPeriod,
    proof_text: 'Transfer made for this rent period',
    proof_path: proofPath,
    idempotency_key: idempotencyKey,
  });
  assert.equal(duplicate.response.status, 200);
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(duplicate.body.payment.id, firstPaymentId);
  const submissionNotifications = await admin.from('notifications').select('id')
    .eq('user_id', landlord.id).eq('event_key', `payment_evidence_submitted:${firstPaymentId}`);
  assert.ifError(submissionNotifications.error);
  assert.equal(submissionNotifications.data.length, 1);
  const { count: pendingCount, error: countError } = await admin.from('payments')
    .select('id', { count: 'exact', head: true }).eq('payer_id', tenant.id).eq('idempotency_key', idempotencyKey);
  assert.ifError(countError);
  assert.equal(pendingCount, 1);

  const tenantLedger = await callApi(tenant, `rent/ledger?tenancy_id=${tenancy}`);
  assert.equal(tenantLedger.response.status, 200);
  const currentPeriod = tenantLedger.body.ledger[0].period_rows.find((period) => period.period === rentPeriod);
  assert.equal(currentPeriod.paid, 0);
  assert.equal(currentPeriod.pending, 600);
  const coTenantPayments = await callApi(coTenant, `payments?tenancy_id=${tenancy}`);
  assert.equal(coTenantPayments.body.payments.length, 1);
  assert.equal(coTenantPayments.body.payments[0].proof_file_url, null);
  assert.equal(coTenantPayments.body.payments[0].proof_text, null);
  assert.equal(coTenantPayments.body.payments[0].payer_id, null);
  const directCoTenantPaymentRead = await coTenant.client.from('payments').select('id').eq('id', firstPaymentId);
  assert.ifError(directCoTenantPaymentRead.error);
  assert.deepEqual(directCoTenantPaymentRead.data, []);
  const directForeignStorageRead = await coTenant.client.storage.from('payment-evidence').download(proofPath);
  assert.ok(directForeignStorageRead.error);
  const landlordDirectEvidenceRead = await landlord.client.storage.from('payment-evidence').download(proofPath);
  assert.ok(landlordDirectEvidenceRead.error);
  const anonRead = await createClient(supabaseUrl, anonKey).from('payments').select('id');
  assert.ok(anonRead.error);
  const allTenantPayments = await callApi(tenant, 'payments');
  assert.equal(allTenantPayments.body.payments.length, 1);
  const multipleTenantLedger = await callApi(tenant, 'rent/ledger');
  assert.equal(multipleTenantLedger.body.ledger.length, 2);
  assert.ok(multipleTenantLedger.body.ledger.some((row) => row.tenancy_id === tenantOtherTenancy));
  const unauthorizedSubmission = await callApi(unrelatedTenant, 'payments', 'POST', {
    tenancy_id: tenancy,
    amount: 1000,
    rent_period: rentPeriod,
    proof_text: 'not linked',
    idempotency_key: randomUUID(),
  });
  assert.equal(unauthorizedSubmission.response.status, 403);
  const unrelatedLedger = await callApi(unrelatedTenant, `rent/ledger?tenancy_id=${tenancy}`);
  assert.equal(unrelatedLedger.response.status, 404);
  const otherLandlordPayments = await callApi(otherLandlord, 'payments');
  assert.deepEqual(otherLandlordPayments.body.payments, []);

  const approved = await callApi(landlord, `payments/${firstPaymentId}`, 'PATCH', { status: 'approved' });
  assert.equal(approved.response.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.payment.status, 'approved');
  const landlordPaymentRows = await callApi(landlord, 'payments');
  const landlordEvidenceUrl = landlordPaymentRows.body.payments.find((payment) => payment.id === firstPaymentId).proof_file_url;
  assert.ok(landlordEvidenceUrl);
  const authorizedEvidenceDownload = await fetch(landlordEvidenceUrl);
  assert.equal(authorizedEvidenceDownload.status, 200);
  assert.match(await authorizedEvidenceDownload.text(), /PDF-1\.7/);
  const repeatedApproval = await callApi(landlord, `payments/${firstPaymentId}`, 'PATCH', { status: 'approved' });
  assert.equal(repeatedApproval.response.status, 200);
  assert.equal(repeatedApproval.body.duplicate, true);
  const approvalNotifications = await admin.from('notifications').select('id')
    .eq('user_id', tenant.id).eq('event_key', `payment_status:${firstPaymentId}:approved`);
  assert.ifError(approvalNotifications.error);
  assert.equal(approvalNotifications.data.length, 1);
  const { data: reviewRows, error: reviewError } = await admin.from('payment_review_history')
    .select('id').eq('payment_id', firstPaymentId);
  assert.ifError(reviewError);
  assert.equal(reviewRows.length, 1);
  const payerReviewHistory = await tenant.client.from('payment_review_history')
    .select('id').eq('payment_id', firstPaymentId);
  assert.ifError(payerReviewHistory.error);
  assert.equal(payerReviewHistory.data.length, 1);
  const coTenantReviewHistory = await coTenant.client.from('payment_review_history')
    .select('id').eq('payment_id', firstPaymentId);
  assert.ifError(coTenantReviewHistory.error);
  assert.deepEqual(coTenantReviewHistory.data, []);
  const { data: receiptRows, error: receiptError } = await admin.from('receipts')
    .select('id,file_path').eq('payment_id', firstPaymentId);
  assert.ifError(receiptError);
  assert.equal(receiptRows.length, 1);
  if (receiptRows[0].file_path) receiptPaths.push(receiptRows[0].file_path);
  const approvedLedger = await callApi(tenant, `rent/ledger?tenancy_id=${tenancy}`);
  assert.equal(approvedLedger.body.ledger[0].period_rows.find((period) => period.period === rentPeriod).paid, 600);

  const rejectedSubmission = await callApi(coTenant, 'payments', 'POST', {
    tenancy_id: tenancy,
    amount: 400,
    rent_period: rentPeriod,
    proof_text: 'Second occupant evidence',
    idempotency_key: randomUUID(),
  });
  assert.equal(rejectedSubmission.response.status, 201, JSON.stringify(rejectedSubmission.body));
  const rejectedPaymentId = rejectedSubmission.body.payment.id;
  paymentIds.push(rejectedPaymentId);
  const missingReason = await callApi(landlord, `payments/${rejectedPaymentId}`, 'PATCH', { status: 'rejected' });
  assert.equal(missingReason.response.status, 400);
  const rejected = await callApi(landlord, `payments/${rejectedPaymentId}`, 'PATCH', {
    status: 'rejected',
    rejection_reason: 'Please provide a clearer record.',
  });
  assert.equal(rejected.response.status, 200);
  const rejectionVisibleToPayer = await callApi(coTenant, `payments?tenancy_id=${tenancy}`);
  assert.equal(rejectionVisibleToPayer.body.payments.find((payment) => payment.id === rejectedPaymentId).rejection_reason, 'Please provide a clearer record.');
  const resubmitted = await callApi(coTenant, 'payments', 'POST', {
    tenancy_id: tenancy,
    amount: 400,
    rent_period: rentPeriod,
    proof_text: 'Replacement payment evidence',
    idempotency_key: randomUUID(),
    supersedes_payment_id: rejectedPaymentId,
  });
  assert.equal(resubmitted.response.status, 201, JSON.stringify(resubmitted.body));
  paymentIds.push(resubmitted.body.payment.id);
  assert.equal(resubmitted.body.payment.evidence_version, 2);
  const resubmittedApproval = await callApi(landlord, `payments/${resubmitted.body.payment.id}`, 'PATCH', { status: 'approved' });
  assert.equal(resubmittedApproval.response.status, 200);
  const { data: resubmittedReceipts, error: resubmittedReceiptsError } = await admin.from('receipts')
    .select('file_path').eq('payment_id', resubmitted.body.payment.id);
  assert.ifError(resubmittedReceiptsError);
  receiptPaths.push(...resubmittedReceipts.map((item) => item.file_path).filter(Boolean));
  const allReviewHistory = await admin.from('payment_review_history').select('id').in('payment_id', [
    firstPaymentId,
    rejectedPaymentId,
    resubmitted.body.payment.id,
  ]);
  assert.ifError(allReviewHistory.error);
  assert.equal(allReviewHistory.data.length, 3);
  const fullyPaidLedger = await callApi(tenant, `rent/ledger?tenancy_id=${tenancy}`);
  assert.equal(fullyPaidLedger.body.ledger[0].period_rows.find((period) => period.period === rentPeriod).paid, 1000);
  const overpaymentEvidence = await callApi(tenant, 'payments', 'POST', {
    tenancy_id: tenancy,
    amount: 1,
    rent_period: rentPeriod,
    proof_text: 'Must not be counted twice',
    idempotency_key: randomUUID(),
  });
  assert.equal(overpaymentEvidence.response.status, 201);
  paymentIds.push(overpaymentEvidence.body.payment.id);
  const overpaymentApproval = await callApi(landlord, `payments/${overpaymentEvidence.body.payment.id}`, 'PATCH', { status: 'approved' });
  assert.equal(overpaymentApproval.response.status, 400);
  assert.equal(overpaymentApproval.body.error.includes('exceed the scheduled rent'), true);
  const repeatedReview = await callApi(otherLandlord, `payments/${resubmitted.body.payment.id}`, 'PATCH', { status: 'approved' });
  assert.equal(repeatedReview.response.status, 403);
  const resubmissionHistory = await admin.from('payments').select('id,status,supersedes_payment_id')
    .in('id', [rejectedPaymentId, resubmitted.body.payment.id]);
  assert.ifError(resubmissionHistory.error);
  assert.equal(resubmissionHistory.data.find((item) => item.id === rejectedPaymentId).status, 'rejected');

  const depositKey = randomUUID();
  const depositBody = {
    tenancy_id: tenancy,
    transaction_type: 'received',
    amount: 700,
    transaction_date: rentPeriod,
    description: 'First deposit instalment',
    idempotency_key: depositKey,
  };
  const landlordDeposit = await callApi(landlord, 'deposits', 'POST', depositBody);
  assert.equal(landlordDeposit.response.status, 201, JSON.stringify(landlordDeposit.body));
  const repeatedDeposit = await callApi(landlord, 'deposits', 'POST', depositBody);
  assert.equal(repeatedDeposit.response.status, 200);
  assert.equal(repeatedDeposit.body.duplicate, true);
  assert.equal(repeatedDeposit.body.transaction.id, landlordDeposit.body.transaction.id);
  const tenantDepositNotifications = await admin.from('notifications').select('id')
    .eq('event_key', `deposit_transaction:${landlordDeposit.body.transaction.id}:${tenant.id}`);
  assert.ifError(tenantDepositNotifications.error);
  assert.equal(tenantDepositNotifications.data.length, 1);
  const coTenantDepositNotifications = await admin.from('notifications').select('id')
    .eq('event_key', `deposit_transaction:${landlordDeposit.body.transaction.id}:${coTenant.id}`);
  assert.ifError(coTenantDepositNotifications.error);
  assert.equal(coTenantDepositNotifications.data.length, 1);
  const tenantDeposit = await callApi(tenant, `deposits?tenancy_id=${tenancy}`);
  assert.equal(tenantDeposit.response.status, 200);
  assert.equal(tenantDeposit.body.deposits[0].agreed_amount, 1200);
  assert.equal(tenantDeposit.body.deposits[0].received_amount, 700);
  assert.equal(tenantDeposit.body.deposits[0].outstanding_amount, 500);
  const overReceipt = await callApi(landlord, 'deposits', 'POST', {
    tenancy_id: tenancy,
    transaction_type: 'received',
    amount: 600,
    idempotency_key: randomUUID(),
  });
  assert.equal(overReceipt.response.status, 400);
  const refund = await callApi(landlord, 'deposits', 'POST', {
    tenancy_id: tenancy,
    transaction_type: 'refund',
    amount: 100,
    idempotency_key: randomUUID(),
  });
  assert.equal(refund.response.status, 201);
  const { count: depositCount, error: depositCountError } = await admin.from('deposit_transactions')
    .select('id', { count: 'exact', head: true }).eq('tenancy_id', tenancy);
  assert.ifError(depositCountError);
  assert.equal(depositCount, 2);
  const unrelatedDeposit = await callApi(unrelatedTenant, `deposits?tenancy_id=${tenancy}`);
  assert.equal(unrelatedDeposit.response.status, 404);
  const directUnauthorisedInsert = await tenant.client.from('payments').insert({
    tenancy_id: otherTenancy,
    payer_id: tenant.id,
    landlord_id: otherLandlord.id,
    amount: 1,
  });
  assert.ok(directUnauthorisedInsert.error);
  const directReceiptInsert = await tenant.client.from('receipts').insert({
    tenancy_id: tenancy,
    issuer_id: tenant.id,
    recipient_id: tenant.id,
    amount: 1,
  });
  assert.ok(directReceiptInsert.error);

  const frequencyProperty = await createProperty(landlord, 'frequency-history-property');
  const frequencyTenancy = await createTenancy(landlord, frequencyProperty, [tenant], 0, '2026-11-01');
  const frequencyUpdate = await callApi(landlord, `tenancies/${frequencyTenancy}`, 'PATCH', {
    rent_frequency: 'weekly',
  });
  assert.equal(frequencyUpdate.response.status, 200, JSON.stringify(frequencyUpdate.body));
  const { data: savedFrequencyHistory, error: savedFrequencyError } = await admin.from('tenancies')
    .select('rent_frequency,rent_change_history').eq('id', frequencyTenancy).single();
  assert.ifError(savedFrequencyError);
  assert.equal(savedFrequencyHistory.rent_frequency, 'weekly');
  assert.equal(savedFrequencyHistory.rent_change_history.at(-1).previous_frequency, 'monthly');
  assert.equal(savedFrequencyHistory.rent_change_history.at(-1).new_frequency, 'weekly');
  assert.ok(savedFrequencyHistory.rent_change_history.at(-1).effective_date
    > savedFrequencyHistory.rent_change_history.at(-1).changed_at.slice(0, 10));

  const frequencyLedger = await callApi(tenant, `rent/ledger?tenancy_id=${frequencyTenancy}`);
  assert.equal(frequencyLedger.response.status, 200);
  const frequencyPeriods = frequencyLedger.body.ledger[0].period_rows;
  const firstWeeklyPeriod = frequencyPeriods.findIndex((period) => period.rent_frequency === 'weekly');
  assert.ok(firstWeeklyPeriod > 0);
  assert.equal(frequencyPeriods[firstWeeklyPeriod - 1].rent_frequency, 'monthly');
  assert.ok(frequencyPeriods[firstWeeklyPeriod].period >= savedFrequencyHistory.rent_change_history.at(-1).effective_date);
});
