import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import nextEnv from '@next/env';
import { createClient } from '@supabase/supabase-js';

nextEnv.loadEnvConfig(process.cwd());

const enabled = process.env.RUN_DOCUMENT_INTEGRATION === '1';

test('Document Vault API, sharing, review, versioning, RLS, and storage isolation', {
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
  const suffix = `documents-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const password = `${randomBytes(18).toString('base64url')}!A1`;
  const userIds = [];
  const propertyIds = [];
  const tenancyIds = [];
  const documentIds = [];
  const storagePaths = [];
  let devServer = null;
  const port = process.env.DOCUMENT_TEST_PORT || '3014';
  const apiBase = process.env.DOCUMENT_TEST_BASE_URL || `http://127.0.0.1:${port}/api`;

  async function startServer() {
    if (process.env.DOCUMENT_TEST_BASE_URL) return;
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
    throw new Error('Document integration API did not become ready');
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
    const response = await fetch(`${apiBase}/${route}`, {
      method,
      headers: {
        authorization: `Bearer ${account.session.access_token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    return { response, body: result };
  }

  async function uploadPdf(account, contents = '%PDF-1.7\nTheHomeProof test fixture') {
    const filePath = `${account.id}/${randomUUID()}.pdf`;
    const { error } = await account.client.storage.from('documents').upload(filePath, Buffer.from(contents), {
      contentType: 'application/pdf',
      upsert: false,
    });
    assert.ifError(error);
    storagePaths.push(filePath);
    return filePath;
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

  async function createTenancy(landlord, propertyId, occupants) {
    const { data: tenancy, error } = await admin.from('tenancies').insert({
      property_id: propertyId,
      landlord_id: landlord.id,
      start_date: new Date().toISOString().slice(0, 10),
      status: 'active',
    }).select('id').single();
    assert.ifError(error);
    tenancyIds.push(tenancy.id);
    for (let index = 0; index < occupants.length; index += 1) {
      const occupant = occupants[index];
      const { error: occupantError } = await admin.from('tenancy_occupants').insert({
        tenancy_id: tenancy.id,
        user_id: occupant.id,
        first_name: occupant.email.split('@')[0],
        last_name: 'Tenant',
        email: occupant.email,
        is_lead: index === 0,
      });
      assert.ifError(occupantError);
    }
    return tenancy.id;
  }

  t.after(async () => {
    const errors = [];
    if (documentIds.length) {
      for (const table of ['document_shares', 'document_review_history', 'document_audit_events', 'document_versions']) {
        const { error } = await admin.from(table).delete().in('document_id', documentIds);
        if (error) errors.push(`${table}: ${error.message}`);
      }
      const { error } = await admin.from('documents').delete().in('id', documentIds);
      if (error) errors.push(`documents: ${error.message}`);
    }
    if (userIds.length) {
      const { error } = await admin.from('notifications').delete().in('user_id', userIds);
      if (error) errors.push(`notifications: ${error.message}`);
    }
    if (storagePaths.length) {
      const { error } = await admin.storage.from('documents').remove(storagePaths);
      if (error) errors.push(`storage: ${error.message}`);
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
      const { error } = await admin.auth.admin.deleteUser(userId);
      if (error) errors.push(`account: ${error.message}`);
    }
    if (devServer && devServer.exitCode === null) devServer.kill('SIGTERM');
    assert.deepEqual(errors, [], `Document integration cleanup failed: ${errors.join('; ')}`);
  });

  await startServer();

  const landlord = await createAccount('landlord', 'landlord');
  const otherLandlord = await createAccount('other-landlord', 'landlord');
  const tenant = await createAccount('tenant', 'tenant');
  const coTenant = await createAccount('co-tenant', 'tenant');
  const property = await createProperty(landlord, 'property');
  const otherProperty = await createProperty(otherLandlord, 'other-property');
  const tenancy = await createTenancy(landlord, property, [tenant, coTenant]);
  const otherTenancy = await createTenancy(otherLandlord, otherProperty, [tenant]);

  const landlordFile = await uploadPdf(landlord);
  const landlordRequestId = randomUUID();
  const landlordUpload = await callApi(landlord, 'documents', 'POST', {
    name: 'Private landlord certificate',
    document_type: 'gas_safety',
    property_id: property,
    tenancy_id: tenancy,
    original_filename: 'gas-certificate.pdf',
    request_id: landlordRequestId,
    file_path: landlordFile,
    shared_with_tenant: true,
  });
  assert.equal(landlordUpload.response.status, 201, JSON.stringify(landlordUpload.body));
  const landlordDocument = landlordUpload.body.document;
  documentIds.push(landlordDocument.id);
  assert.equal(landlordDocument.shared_with_tenant, false);
  assert.equal(landlordDocument.file_path, undefined);
  const duplicateUpload = await callApi(landlord, 'documents', 'POST', {
    name: 'Private landlord certificate',
    document_type: 'gas_safety',
    property_id: property,
    tenancy_id: tenancy,
    request_id: landlordRequestId,
    file_path: landlordFile,
  });
  assert.equal(duplicateUpload.response.status, 200);
  assert.equal(duplicateUpload.body.duplicate, true);
  const { count: duplicateCount, error: duplicateCountError } = await admin.from('documents')
    .select('id', { count: 'exact', head: true }).eq('user_id', landlord.id).eq('request_id', landlordRequestId);
  assert.ifError(duplicateCountError);
  assert.equal(duplicateCount, 1);
  const foreignStoragePath = await callApi(landlord, 'documents', 'POST', {
    name: 'Foreign path',
    document_type: 'other',
    request_id: randomUUID(),
    file_path: `${tenant.id}/${randomUUID()}.pdf`,
  });
  assert.equal(foreignStoragePath.response.status, 400);

  let tenantDocs = await callApi(tenant, `documents?tenancy_id=${tenancy}`);
  assert.equal(tenantDocs.response.status, 200);
  assert.equal(tenantDocs.body.documents.some((item) => item.id === landlordDocument.id), false);
  const badCrossLandlordShare = await callApi(landlord, `documents/${landlordDocument.id}/share`, 'POST', {
    tenancy_id: otherTenancy,
    recipient_ids: [tenant.id],
  });
  assert.equal(badCrossLandlordShare.response.status, 403);

  const tenantDirectQuery = await coTenant.client.from('documents').select('id').eq('id', landlordDocument.id);
  assert.ifError(tenantDirectQuery.error);
  assert.deepEqual(tenantDirectQuery.data, []);
  const directStorageRead = await coTenant.client.storage.from('documents').download(landlordFile);
  assert.ok(directStorageRead.error);

  const shareResult = await callApi(landlord, `documents/${landlordDocument.id}/share`, 'POST', {
    tenancy_id: tenancy,
    recipient_ids: [tenant.id],
  });
  assert.equal(shareResult.response.status, 200, JSON.stringify(shareResult.body));
  const landlordNotification = await admin.from('notifications').select('id')
    .eq('user_id', tenant.id).eq('type', 'document_shared');
  assert.equal(landlordNotification.data.length, 1);
  tenantDocs = await callApi(tenant, `documents?tenancy_id=${tenancy}`);
  assert.equal(tenantDocs.body.documents.some((item) => item.id === landlordDocument.id), true);
  const coTenantDocs = await callApi(coTenant, `documents?tenancy_id=${tenancy}`);
  assert.equal(coTenantDocs.body.documents.some((item) => item.id === landlordDocument.id), false);
  const freshLink = await callApi(tenant, `documents/${landlordDocument.id}/download`);
  assert.equal(freshLink.response.status, 200);
  assert.equal(freshLink.body.expires_in, 300);
  const secondRecipientShare = await callApi(landlord, `documents/${landlordDocument.id}/share`, 'POST', {
    tenancy_id: tenancy,
    recipient_ids: [tenant.id, coTenant.id],
  });
  assert.equal(secondRecipientShare.response.status, 200);
  const coTenantAfterShare = await callApi(coTenant, `documents?tenancy_id=${tenancy}`);
  assert.equal(coTenantAfterShare.body.documents.some((item) => item.id === landlordDocument.id), true);
  const unrelatedLandlordQuery = await otherLandlord.client.from('documents').select('id').eq('id', landlordDocument.id);
  assert.ifError(unrelatedLandlordQuery.error);
  assert.deepEqual(unrelatedLandlordQuery.data, []);
  const tenantShare = secondRecipientShare.body.shares.find((item) => item.recipient_id === tenant.id);
  const revokedLandlordShare = await callApi(landlord, `documents/${landlordDocument.id}/revoke`, 'POST', {
    share_id: tenantShare.id,
  });
  assert.equal(revokedLandlordShare.response.status, 200);
  const tenantAfterUnshare = await callApi(tenant, `documents?tenancy_id=${tenancy}`);
  assert.equal(tenantAfterUnshare.body.documents.some((item) => item.id === landlordDocument.id), false);
  const tenantUnsharedDownload = await callApi(tenant, `documents/${landlordDocument.id}/download`);
  assert.equal(tenantUnsharedDownload.response.status, 404);
  const coTenantAfterUnshare = await callApi(coTenant, `documents?tenancy_id=${tenancy}`);
  assert.equal(coTenantAfterUnshare.body.documents.some((item) => item.id === landlordDocument.id), true);
  const landlordShareHistory = await callApi(landlord, 'documents');
  assert.equal(landlordShareHistory.body.documents.find((item) => item.id === landlordDocument.id)
    .shares.some((share) => share.id === tenantShare.id && share.revoked_at), true);

  const tenantFile = await uploadPdf(tenant, '%PDF-1.7\nTenant submission v1');
  const tenantRequestId = randomUUID();
  const tenantUpload = await callApi(tenant, 'documents', 'POST', {
    name: 'Tenant proof',
    document_type: 'employment_income',
    property_id: property,
    tenancy_id: tenancy,
    original_filename: 'proof.pdf',
    request_id: tenantRequestId,
    file_path: tenantFile,
  });
  assert.equal(tenantUpload.response.status, 201, JSON.stringify(tenantUpload.body));
  const tenantDocument = tenantUpload.body.document;
  documentIds.push(tenantDocument.id);
  assert.equal(tenantDocument.shared_with_tenant, false);
  assert.equal(tenantDocument.review_status, 'pending_review');
  const landlordBeforeSubmission = await callApi(landlord, 'documents');
  assert.equal(landlordBeforeSubmission.body.documents.some((item) => item.id === tenantDocument.id), false);

  const submitted = await callApi(tenant, `documents/${tenantDocument.id}/share`, 'POST', { tenancy_id: tenancy });
  assert.equal(submitted.response.status, 200, JSON.stringify(submitted.body));
  const duplicateSubmission = await callApi(tenant, `documents/${tenantDocument.id}/share`, 'POST', { tenancy_id: tenancy });
  assert.equal(duplicateSubmission.response.status, 200);
  const submissionNotifications = await admin.from('notifications').select('id')
    .eq('user_id', landlord.id).eq('type', 'document_submitted');
  assert.equal(submissionNotifications.data.length, 1);

  const wrongLandlordReview = await callApi(otherLandlord, `documents/${tenantDocument.id}/review`, 'PATCH', {
    review_status: 'approved',
  });
  assert.equal(wrongLandlordReview.response.status, 403);
  const landlordView = await callApi(landlord, `documents?tenancy_id=${tenancy}`);
  assert.equal(landlordView.body.documents.some((item) => item.id === tenantDocument.id), true);
  const tenantCrossTenancyShare = await callApi(tenant, `documents/${tenantDocument.id}/share`, 'POST', {
    tenancy_id: otherTenancy,
  });
  assert.equal(tenantCrossTenancyShare.response.status, 403);

  const rejected = await callApi(landlord, `documents/${tenantDocument.id}/review`, 'PATCH', {
    review_status: 'rejected',
    review_comment: 'Please provide a current document.',
  });
  assert.equal(rejected.response.status, 200, JSON.stringify(rejected.body));
  const tenantAfterReview = await callApi(tenant, `documents?tenancy_id=${tenancy}`);
  const reviewedTenantDocument = tenantAfterReview.body.documents.find((item) => item.id === tenantDocument.id);
  assert.equal(reviewedTenantDocument.review_status, 'rejected');
  assert.equal(reviewedTenantDocument.review_history.length, 1);
  const reviewNotification = await admin.from('notifications').select('id')
    .eq('user_id', tenant.id).eq('type', 'document_review_updated');
  assert.equal(reviewNotification.data.length, 1);
  const replacementRequested = await callApi(landlord, `documents/${tenantDocument.id}/review`, 'PATCH', {
    review_status: 'replacement_requested',
    review_comment: 'Please upload the current version.',
  });
  assert.equal(replacementRequested.response.status, 200);
  const tenantAfterReplacementRequest = await callApi(tenant, `documents?tenancy_id=${tenancy}`);
  const replacementRequestedDocument = tenantAfterReplacementRequest.body.documents
    .find((item) => item.id === tenantDocument.id);
  assert.equal(replacementRequestedDocument.review_status, 'replacement_requested');
  assert.equal(replacementRequestedDocument.review_history.length, 2);
  const replacementRequestNotifications = await admin.from('notifications').select('id')
    .eq('user_id', tenant.id).eq('type', 'document_review_updated');
  assert.equal(replacementRequestNotifications.data.length, 2);

  const replacementFile = await uploadPdf(tenant, '%PDF-1.7\nTenant submission v2');
  const replacement = await callApi(tenant, `documents/${tenantDocument.id}`, 'PATCH', {
    file_path: replacementFile,
    original_filename: 'proof-replacement.pdf',
  });
  assert.equal(replacement.response.status, 200, JSON.stringify(replacement.body));
  assert.equal(replacement.body.document.version, 2);
  const tenantAfterReplacement = await callApi(tenant, `documents?tenancy_id=${tenancy}`);
  const replacedTenantDocument = tenantAfterReplacement.body.documents.find((item) => item.id === tenantDocument.id);
  assert.equal(replacedTenantDocument.versions.length, 1);
  assert.equal(replacedTenantDocument.versions[0].version_number, 1);
  assert.equal(replacedTenantDocument.review_history.length, 2);
  assert.equal(replacedTenantDocument.review_status, 'pending_review');
  const replacementNotifications = await admin.from('notifications').select('id')
    .eq('user_id', landlord.id).eq('type', 'document_replacement_submitted');
  assert.equal(replacementNotifications.data.length, 1);
  const approved = await callApi(landlord, `documents/${tenantDocument.id}/review`, 'PATCH', {
    review_status: 'approved',
  });
  assert.equal(approved.response.status, 200);
  const tenantAfterApproval = await callApi(tenant, `documents?tenancy_id=${tenancy}`);
  const approvedTenantDocument = tenantAfterApproval.body.documents.find((item) => item.id === tenantDocument.id);
  assert.equal(approvedTenantDocument.review_status, 'approved');
  assert.equal(approvedTenantDocument.review_history.length, 3);
  assert.equal(approvedTenantDocument.review_history[0].version_number, 2);
  const allReviewNotifications = await admin.from('notifications').select('id')
    .eq('user_id', tenant.id).eq('type', 'document_review_updated');
  assert.equal(allReviewNotifications.data.length, 3);
  const historicalVersionLink = await callApi(tenant, `documents/${tenantDocument.id}/versions/1/download`);
  assert.equal(historicalVersionLink.response.status, 200);
  assert.equal(historicalVersionLink.body.expires_in, 300);
  const landlordHistoricalLink = await callApi(landlord, `documents/${tenantDocument.id}/versions/1/download`);
  assert.equal(landlordHistoricalLink.response.status, 200);
  assert.equal(landlordHistoricalLink.body.expires_in, 300);
  const coTenantHistoricalLink = await callApi(coTenant, `documents/${tenantDocument.id}/versions/1/download`);
  assert.equal(coTenantHistoricalLink.response.status, 404);
  const unrelatedHistoricalLink = await callApi(otherLandlord, `documents/${tenantDocument.id}/versions/1/download`);
  assert.equal(unrelatedHistoricalLink.response.status, 404);

  const otherTenancyDocuments = await callApi(tenant, `documents?tenancy_id=${otherTenancy}`);
  assert.equal(otherTenancyDocuments.body.documents.some((item) => item.id === tenantDocument.id), false);
  const revokeTenantSubmission = await callApi(tenant, `documents/${tenantDocument.id}/revoke`, 'POST', {
    share_id: submitted.body.shares[0].id,
  });
  assert.equal(revokeTenantSubmission.response.status, 200);
  const landlordAfterRevocation = await callApi(landlord, `documents?tenancy_id=${tenancy}`);
  assert.equal(landlordAfterRevocation.body.documents.some((item) => item.id === tenantDocument.id), false);
  const revokedDownload = await callApi(landlord, `documents/${tenantDocument.id}/download`);
  assert.equal(revokedDownload.response.status, 404);
  const revokedVersionDownload = await callApi(landlord, `documents/${tenantDocument.id}/versions/1/download`);
  assert.equal(revokedVersionDownload.response.status, 404);
  const directLandlordQuery = await landlord.client.from('documents').select('id').eq('id', tenantDocument.id);
  assert.ifError(directLandlordQuery.error);
  assert.deepEqual(directLandlordQuery.data, []);

  const fakePdfPath = `${landlord.id}/${randomUUID()}.pdf`;
  const { error: fakeUploadError } = await landlord.client.storage.from('documents')
    .upload(fakePdfPath, Buffer.from('not a PDF'), { contentType: 'application/pdf', upsert: false });
  assert.ifError(fakeUploadError);
  storagePaths.push(fakePdfPath);
  const fakeUpload = await callApi(landlord, 'documents', 'POST', {
    name: 'Invalid PDF',
    document_type: 'other',
    request_id: randomUUID(),
    file_path: fakePdfPath,
  });
  assert.equal(fakeUpload.response.status, 400);

  const unauthorizedInsert = await tenant.client.from('document_shares').insert({
    document_id: landlordDocument.id,
    tenancy_id: tenancy,
    recipient_id: tenant.id,
    recipient_role: 'tenant',
    shared_by: tenant.id,
  });
  assert.ok(unauthorizedInsert.error);
});
