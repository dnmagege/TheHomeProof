import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import nextEnv from '@next/env';
import { createClient } from '@supabase/supabase-js';

nextEnv.loadEnvConfig(process.cwd());

const enabled = process.env.RUN_INVENTORY_INTEGRATION === '1';

test('inventory persistence, review history, sharing, tenant responses, RLS, and storage isolation', {
  skip: !enabled,
}, async (t) => {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  assert.ok(supabaseUrl && anonKey && serviceKey, 'Supabase integration configuration is required');

  const baseUrl = process.env.INVENTORY_TEST_BASE_URL || 'http://127.0.0.1:3003/api';
  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const auth = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const suffix = `inventory-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const password = `${randomBytes(18).toString('base64url')}!A1`;
  const userIds = [];
  const propertyIds = [];
  const roomIds = [];
  const tenancyIds = [];
  const inventoryIds = [];
  const storagePaths = [];

  async function createAccount(label, role) {
    const email = `${suffix}-${label}@example.com`;
    const { data, error } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { name: label },
    });
    assert.ifError(error);
    assert.ok(data.user);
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

    const { data: login, error: loginError } = await auth.auth.signInWithPassword({ email, password });
    assert.ifError(loginError);
    assert.ok(login.session);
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

  async function callApi(path, method, body, account) {
    const headers = { 'content-type': 'application/json' };
    if (account) headers.authorization = `Bearer ${account.session.access_token}`;
    const response = await fetch(`${baseUrl}/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    return { response, body: result };
  }

  async function createProperty(owner, name) {
    const { data, error } = await admin.from('properties').insert({
      landlord_id: owner.id,
      name: `${suffix} ${name}`,
      address_line1: `${suffix} ${name}`,
      country: 'GB',
    }).select('id').single();
    assert.ifError(error);
    propertyIds.push(data.id);
    return data.id;
  }

  async function createActiveRoomTenancy(owner, tenant, propertyId, roomId) {
    const { data: tenancy, error: tenancyError } = await admin.from('tenancies').insert({
      property_id: propertyId,
      landlord_id: owner.id,
      tenant_id: tenant.id,
      tenant_email: tenant.email,
      start_date: new Date().toISOString().slice(0, 10),
      rent_amount: 1200,
      rent_frequency: 'monthly',
      scope: 'room',
      status: 'active',
    }).select('id').single();
    assert.ifError(tenancyError);
    tenancyIds.push(tenancy.id);

    const { error: occupantError } = await admin.from('tenancy_occupants').insert({
      tenancy_id: tenancy.id,
      user_id: tenant.id,
      first_name: 'Inventory',
      last_name: 'Tenant',
      email: tenant.email,
      is_lead: true,
    });
    assert.ifError(occupantError);
    const { error: assignmentError } = await admin.from('tenancy_room_assignments').insert({
      tenancy_id: tenancy.id,
      room_id: roomId,
      created_by: owner.id,
    });
    assert.ifError(assignmentError);
    return tenancy.id;
  }

  t.after(async () => {
    const errors = [];
    for (const inventoryId of inventoryIds) {
      for (const table of [
        'inventory_responses',
        'inventory_versions',
        'inventory_comments',
        'inventory_audit_events',
        'inventory_shares',
      ]) {
        const { error } = await admin.from(table).delete().eq('inventory_id', inventoryId);
        if (error) errors.push(`${table}: ${error.message}`);
      }
      const { error } = await admin.from('inventories').delete().eq('id', inventoryId);
      if (error) errors.push(`inventory: ${error.message}`);
    }
    for (const tenancyId of tenancyIds) {
      for (const table of ['tenancy_room_assignments', 'tenancy_invitations', 'tenancy_occupants']) {
        const { error } = await admin.from(table).delete().eq('tenancy_id', tenancyId);
        if (error) errors.push(`${table}: ${error.message}`);
      }
      const { error } = await admin.from('tenancies').delete().eq('id', tenancyId);
      if (error) errors.push(`tenancy: ${error.message}`);
    }
    if (storagePaths.length) {
      const { error } = await admin.storage.from('property-evidence').remove(storagePaths);
      if (error) errors.push(`storage objects: ${error.message}`);
    }
    for (const roomId of roomIds) {
      const { error } = await admin.from('rooms').delete().eq('id', roomId);
      if (error) errors.push(`room: ${error.message}`);
    }
    for (const propertyId of propertyIds) {
      const { error } = await admin.from('properties').delete().eq('id', propertyId);
      if (error) errors.push(`property: ${error.message}`);
    }
    for (const userId of userIds) {
      const { error: subscriptionError } = await admin.from('user_subscriptions').delete().eq('user_id', userId);
      if (subscriptionError) errors.push(`test subscription: ${subscriptionError.message}`);
      const { error } = await admin.auth.admin.deleteUser(userId);
      if (error) errors.push(`test account: ${error.message}`);
    }
    assert.deepEqual(errors, [], `Integration test cleanup failed: ${errors.join('; ')}`);
  });

  const landlord = await createAccount('landlord', 'landlord');
  const otherLandlord = await createAccount('other-landlord', 'landlord');
  const tenant = await createAccount('tenant', 'tenant');
  const unrelatedTenant = await createAccount('unrelated-tenant', 'tenant');

  const propertyId = await createProperty(landlord, 'property');
  const { data: room, error: roomError } = await admin.from('rooms').insert({
    property_id: propertyId,
    name: `${suffix} bedroom`,
  }).select('id').single();
  assert.ifError(roomError);
  roomIds.push(room.id);
  const tenancyId = await createActiveRoomTenancy(landlord, tenant, propertyId, room.id);

  const secondPropertyId = await createProperty(otherLandlord, 'second-property');
  const { data: secondTenancy, error: secondTenancyError } = await admin.from('tenancies').insert({
    property_id: secondPropertyId,
    landlord_id: otherLandlord.id,
    tenant_id: tenant.id,
    tenant_email: tenant.email,
    start_date: new Date().toISOString().slice(0, 10),
    rent_amount: 900,
    rent_frequency: 'monthly',
    scope: 'whole_property',
    status: 'active',
  }).select('id').single();
  assert.ifError(secondTenancyError);
  tenancyIds.push(secondTenancy.id);
  const { error: secondOccupantError } = await admin.from('tenancy_occupants').insert({
    tenancy_id: secondTenancy.id,
    user_id: tenant.id,
    first_name: 'Inventory',
    last_name: 'Tenant',
    email: tenant.email,
    is_lead: true,
  });
  assert.ifError(secondOccupantError);

  const photoPath = `${landlord.id}/${suffix}/inventory.png`;
  const { error: uploadError } = await admin.storage.from('property-evidence').upload(
    photoPath,
    await readFile(new URL('./fixtures/inventory-bedroom.png', import.meta.url)),
    { contentType: 'image/png', upsert: false },
  );
  assert.ifError(uploadError);
  storagePaths.push(photoPath);

  const requestId = randomUUID();
  const draftPayload = {
    request_id: requestId,
    property_id: propertyId,
    tenancy_id: tenancyId,
    room_id: room.id,
    title: 'Move-in inventory',
    photo_paths: [photoPath],
    ai_inventory_json: {
      summary: 'Initial condition',
      source: 'manual',
      review_status: 'draft',
      rooms: [{
        name: 'Bedroom',
        walls_condition: 'good',
        floor_condition: 'fair',
        overall_notes: 'One mark beside the window',
        items: [{ item: 'Wardrobe', description: 'Two-door wardrobe', condition: 'good', quantity: 1 }],
      }],
    },
  };
  const created = await callApi('inventories', 'POST', draftPayload, landlord);
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.inventory.status, 'draft');
  const inventoryId = created.body.inventory.id;
  inventoryIds.push(inventoryId);

  const duplicate = await callApi('inventories', 'POST', draftPayload, landlord);
  assert.equal(duplicate.response.status, 200, JSON.stringify(duplicate.body));
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(duplicate.body.inventory.id, inventoryId);

  const { data: ownerRead, error: ownerReadError } = await landlord.client
    .from('inventories').select('id').eq('id', inventoryId).maybeSingle();
  assert.ok(ownerReadError, 'Inventory documents should be available only through the sanitizing API');
  assert.equal(ownerRead, null);
  const { data: unrelatedRead, error: unrelatedReadError } = await unrelatedTenant.client
    .from('inventories').select('id').eq('id', inventoryId);
  assert.ok(unrelatedReadError, 'Direct inventory document access must be denied to unrelated accounts');
  assert.equal(unrelatedRead, null);
  const { error: directInsertError } = await landlord.client.from('inventories').insert({
    property_id: propertyId,
    created_by: landlord.id,
    title: 'Direct RLS bypass attempt',
  });
  assert.ok(directInsertError, 'Authenticated direct inventory inserts must be denied');

  const otherLandlordRead = await callApi(`inventories/${inventoryId}`, 'GET', undefined, otherLandlord);
  assert.equal(otherLandlordRead.response.status, 403);
  const unsharedTenantRead = await callApi('tenant/inventories', 'GET', undefined, tenant);
  assert.equal(unsharedTenantRead.response.status, 200);
  assert.deepEqual(unsharedTenantRead.body.inventories, []);
  const unrelatedDirectRead = await callApi(`inventories/${inventoryId}`, 'GET', undefined, unrelatedTenant);
  assert.equal(unrelatedDirectRead.response.status, 403);

  const reviewedPayload = {
    ...draftPayload.ai_inventory_json,
    review_status: 'reviewed',
    rooms: [{
      ...draftPayload.ai_inventory_json.rooms[0],
      items: [{
        ...draftPayload.ai_inventory_json.rooms[0].items[0],
        notes: 'Confirmed by landlord',
      }],
    }],
  };
  const reviewed = await callApi(`inventories/${inventoryId}`, 'PATCH', {
    base_version: 1,
    title: draftPayload.title,
    status: 'reviewed',
    ai_inventory_json: reviewedPayload,
  }, landlord);
  assert.equal(reviewed.response.status, 200, JSON.stringify(reviewed.body));
  assert.equal(reviewed.body.inventory.ai_inventory_json.version, 2);

  const staleRevision = await callApi(`inventories/${inventoryId}`, 'PATCH', {
    base_version: 1,
    title: draftPayload.title,
    status: 'reviewed',
    ai_inventory_json: reviewedPayload,
  }, landlord);
  assert.equal(staleRevision.response.status, 409);

  const shareResult = await callApi(`inventories/${inventoryId}/share`, 'POST', {
    tenancy_id: tenancyId,
  }, landlord);
  assert.equal(shareResult.response.status, 201, JSON.stringify(shareResult.body));
  const shareId = shareResult.body.share.id;
  const tenantShareRead = await tenant.client.from('inventory_shares').select('id')
    .eq('id', shareId).maybeSingle();
  assert.ifError(tenantShareRead.error);
  assert.equal(tenantShareRead.data?.id, shareId);
  const unrelatedShareRead = await unrelatedTenant.client.from('inventory_shares').select('id')
    .eq('id', shareId);
  assert.ifError(unrelatedShareRead.error);
  assert.deepEqual(unrelatedShareRead.data, []);

  const otherTenancyView = await callApi(
    `tenant/inventories?tenancy_id=${encodeURIComponent(secondTenancy.id)}`,
    'GET',
    undefined,
    tenant,
  );
  assert.equal(otherTenancyView.response.status, 200);
  assert.deepEqual(otherTenancyView.body.inventories, []);

  const tenantView = await callApi(
    `tenant/inventories?tenancy_id=${encodeURIComponent(tenancyId)}`,
    'GET',
    undefined,
    tenant,
  );
  assert.equal(tenantView.response.status, 200, JSON.stringify(tenantView.body));
  assert.equal(tenantView.body.inventories.length, 1);
  assert.equal(tenantView.body.inventories[0].id, inventoryId);
  assert.equal(tenantView.body.inventories[0].ai_inventory_json.review_history, undefined);
  assert.equal(typeof tenantView.body.inventories[0].photos[0], 'string');
  const tenantStorageRead = await tenant.client.storage.from('property-evidence').download(photoPath);
  assert.ok(tenantStorageRead.error, 'Tenant storage access must remain blocked outside signed URLs');

  const tenantDetail = await callApi(
    `inventories/${inventoryId}?tenancy_id=${encodeURIComponent(tenancyId)}`,
    'GET',
    undefined,
    tenant,
  );
  assert.equal(tenantDetail.response.status, 200, JSON.stringify(tenantDetail.body));
  assert.equal(tenantDetail.body.inventory.ai_inventory_json.private_notes, undefined);

  const comment = await callApi(`inventory-shares/${shareId}/comments`, 'POST', {
    finding_ref: 'room:0:item:0',
    inventory_version: 2,
    comment_type: 'inaccuracy',
    body: 'The wardrobe has a damaged hinge.',
  }, tenant);
  assert.equal(comment.response.status, 201, JSON.stringify(comment.body));

  const response = await callApi(`inventory-shares/${shareId}/acknowledgement`, 'POST', {
    acknowledged: true,
    position: 'disagrees',
  }, tenant);
  assert.equal(response.response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.share.tenant_position, 'disagrees');
  const acknowledgementEventKey = `inventory_acknowledged:${shareId}:${response.body.share.receipt_acknowledged_version}:${tenant.id}`;
  const acknowledgementNotifications = await admin.from('notifications').select('id')
    .eq('user_id', landlord.id).eq('event_key', acknowledgementEventKey);
  assert.ifError(acknowledgementNotifications.error);
  assert.equal(acknowledgementNotifications.data.length, 1);
  const repeatedAcknowledgement = await callApi(`inventory-shares/${shareId}/acknowledgement`, 'POST', {
    acknowledged: true,
    position: 'disagrees',
  }, tenant);
  assert.equal(repeatedAcknowledgement.response.status, 200);
  const repeatedAcknowledgementNotifications = await admin.from('notifications').select('id')
    .eq('user_id', landlord.id).eq('event_key', acknowledgementEventKey);
  assert.ifError(repeatedAcknowledgementNotifications.error);
  assert.equal(repeatedAcknowledgementNotifications.data.length, 1);

  const landlordDetail = await callApi(`inventories/${inventoryId}`, 'GET', undefined, landlord);
  assert.equal(landlordDetail.response.status, 200, JSON.stringify(landlordDetail.body));
  assert.ok(landlordDetail.body.versions.some((version) => version.version === 1));
  assert.ok(landlordDetail.body.versions.some((version) => version.version === 2));
  assert.equal(landlordDetail.body.responses.length, 2);

  const unshare = await callApi(
    `inventories/${inventoryId}/share?tenancy_id=${encodeURIComponent(tenancyId)}`,
    'DELETE',
    undefined,
    landlord,
  );
  assert.equal(unshare.response.status, 200, JSON.stringify(unshare.body));
  const hiddenAfterUnshare = await callApi(
    `tenant/inventories?tenancy_id=${encodeURIComponent(tenancyId)}`,
    'GET',
    undefined,
    tenant,
  );
  assert.equal(hiddenAfterUnshare.response.status, 200);
  assert.deepEqual(hiddenAfterUnshare.body.inventories, []);
  const deniedAfterUnshare = await tenant.client.from('inventory_shares').select('id').eq('id', shareId);
  assert.ifError(deniedAfterUnshare.error);
  assert.deepEqual(deniedAfterUnshare.data, []);
  const savedResponses = await admin.from('inventory_responses').select('id')
    .eq('inventory_id', inventoryId).eq('tenancy_id', tenancyId);
  assert.ifError(savedResponses.error);
  assert.equal(savedResponses.data.length, 2);

  const foreignShare = await callApi(`inventories/${inventoryId}/share`, 'POST', {
    tenancy_id: secondTenancy.id,
  }, otherLandlord);
  assert.equal(foreignShare.response.status, 403);

  if (process.env.RUN_INVENTORY_AI_INTEGRATION === '1') {
    assert.ok(process.env.OPENAI_API_KEY, 'OPENAI_API_KEY is required for the opt-in AI integration test');
    const aiRequestId = randomUUID();
    const aiPayload = {
      property_id: propertyId,
      title: 'AI generated inventory test',
      request_id: aiRequestId,
      photo_paths: [photoPath],
    };
    const generated = await callApi('inventories/generate', 'POST', aiPayload, landlord);
    assert.equal(generated.response.status, 201, JSON.stringify(generated.body));
    const aiInventoryId = generated.body.inventory.id;
    inventoryIds.push(aiInventoryId);
    assert.equal(generated.body.inventory.ai_inventory_json.source, 'ai');
    const { data: persistedAiInventory, error: persistedAiError } = await admin
      .from('inventories')
      .select('id, ai_inventory_json, status')
      .eq('id', aiInventoryId)
      .maybeSingle();
    assert.ifError(persistedAiError);
    assert.equal(persistedAiInventory?.id, aiInventoryId);
    assert.equal(persistedAiInventory?.ai_inventory_json?.source, 'ai');
    assert.equal(persistedAiInventory?.status, 'draft');

    const replay = await callApi('inventories/generate', 'POST', aiPayload, landlord);
    assert.equal(replay.response.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.duplicate, true);
    assert.equal(replay.body.inventory.id, aiInventoryId);
  }
});
