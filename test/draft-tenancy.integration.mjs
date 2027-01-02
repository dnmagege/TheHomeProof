import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import nextEnv from '@next/env';
import { createClient } from '@supabase/supabase-js';

const { loadEnvConfig } = nextEnv;
loadEnvConfig(process.cwd());

const enabled = process.env.RUN_DRAFT_TENANCY_INTEGRATION === '1';

test('draft tenancy creation, editing, activation, invitations, room conflicts, and isolation', {
  skip: !enabled,
}, async (t) => {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  assert.ok(supabaseUrl && anonKey && serviceKey, 'Supabase integration configuration is required');

  const baseUrl = process.env.DRAFT_TENANCY_TEST_BASE_URL || 'http://127.0.0.1:3003/api';
  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const auth = createClient(supabaseUrl, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const suffix = `draft-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const password = `${randomBytes(18).toString('base64url')}!A1`;
  const userIds = [];
  const propertyIds = [];
  const buildingIds = [];
  const roomIds = [];
  const tenancyIds = [];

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
    const account = {
      id: data.user.id,
      email,
      session: login.session,
      client: createClient(supabaseUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: `Bearer ${login.session.access_token}` } },
      }),
    };
    return account;
  }

  async function callApi(path, method, body, account) {
    const headers = { 'content-type': 'application/json' };
    if (account) headers.authorization = `Bearer ${account.session.access_token}`;
    const response = await fetch(`${baseUrl}/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { response, body: await response.json() };
  }

  async function makeProperty(landlord, label) {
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

  async function createDraft(landlord, propertyId, roomId, email, startDate = null) {
    const result = await callApi('tenancies', 'POST', {
      status: 'draft',
      scope: 'room',
      property_id: propertyId,
      room_ids: roomId ? [roomId] : [],
      start_date: startDate,
      end_date: null,
      rent_amount: 1200,
      rent_frequency: 'monthly',
      deposit_amount: 600,
      tenancy_type: 'fixed',
      tenants: [{ first_name: 'Prospective', last_name: 'Tenant', email, is_lead: true }],
    }, landlord);
    assert.equal(result.response.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.tenancy.status, 'draft');
    tenancyIds.push(result.body.tenancy.id);
    return result.body.tenancy;
  }

  t.after(async () => {
    const errors = [];
    for (const tenancyId of tenancyIds) {
      for (const table of ['tenancy_room_assignments', 'tenancy_invitations', 'tenancy_occupants']) {
        const { error } = await admin.from(table).delete().eq('tenancy_id', tenancyId);
        if (error) errors.push(`${table}: ${error.message}`);
      }
      const { error } = await admin.from('tenancies').delete().eq('id', tenancyId);
      if (error) errors.push(`tenancy: ${error.message}`);
    }
    for (const roomId of roomIds) {
      await admin.from('rooms').update({ status: 'available' }).eq('id', roomId);
      const { error } = await admin.from('rooms').delete().eq('id', roomId);
      if (error) errors.push(`room: ${error.message}`);
    }
    for (const propertyId of propertyIds) {
      const { error } = await admin.from('properties').delete().eq('id', propertyId);
      if (error) errors.push(`property: ${error.message}`);
    }
    for (const buildingId of buildingIds) {
      const { error } = await admin.from('buildings').delete().eq('id', buildingId);
      if (error) errors.push(`building: ${error.message}`);
    }
    for (const userId of userIds) {
      const { error } = await admin.auth.admin.deleteUser(userId);
      if (error) errors.push(`test account: ${error.message}`);
    }
    assert.deepEqual(errors, [], `Integration test cleanup failed: ${errors.join('; ')}`);
  });

  const landlord = await createAccount('landlord', 'landlord');
  const otherLandlord = await createAccount('other-landlord', 'landlord');
  const tenant = await createAccount('tenant', 'tenant');
  const secondTenant = await createAccount('second-tenant', 'tenant');
  const propertyId = await makeProperty(landlord, 'property');
  const buildingResponse = await callApi('buildings', 'POST', {
    name: `${suffix} building`,
    address_line1: `${suffix} building address`,
  }, landlord);
  assert.equal(buildingResponse.response.status, 201, JSON.stringify(buildingResponse.body));
  const buildingId = buildingResponse.body.building.id;
  buildingIds.push(buildingId);
  const unit = await admin.from('properties').insert({
    landlord_id: landlord.id,
    building_id: buildingId,
    name: `${suffix} Flat 1`,
    unit_name: `${suffix} Flat 1`,
    management_mode: 'building_unit',
    property_type: 'flat_unit',
    address_line1: `${suffix} Flat 1 address`,
    country: 'GB',
  }).select('id').single();
  assert.ifError(unit.error);
  propertyIds.push(unit.data.id);

  const unitDraft = await callApi('tenancies', 'POST', {
    status: 'draft',
    scope: 'flat_unit',
    property_id: unit.data.id,
    building_id: buildingId,
    rent_amount: 900,
    rent_frequency: 'monthly',
    deposit_amount: 450,
    tenancy_type: 'periodic',
    tenants: [],
  }, landlord);
  assert.equal(unitDraft.response.status, 201, JSON.stringify(unitDraft.body));
  tenancyIds.push(unitDraft.body.tenancy.id);
  assert.equal(unitDraft.body.tenancy.status, 'draft');
  assert.equal(unitDraft.body.tenancy.property_id, unit.data.id);
  assert.equal(unitDraft.body.tenancy.building_id, buildingId);
  assert.equal(unitDraft.body.tenancy.tenancy_type, 'periodic');

  const buildingDraft = await callApi('tenancies', 'POST', {
    status: 'draft',
    scope: 'building',
    property_id: null,
    building_id: buildingId,
    rent_amount: 4000,
    rent_frequency: 'monthly',
    deposit_amount: 2000,
    tenancy_type: 'fixed',
    tenants: [],
  }, landlord);
  assert.equal(buildingDraft.response.status, 201, JSON.stringify(buildingDraft.body));
  tenancyIds.push(buildingDraft.body.tenancy.id);
  assert.equal(buildingDraft.body.tenancy.status, 'draft');
  assert.equal(buildingDraft.body.tenancy.property_id, null);
  assert.equal(buildingDraft.body.tenancy.building_id, buildingId);

  const roomResult = await callApi('rooms', 'POST', {
    property_id: propertyId,
    name: `${suffix} bedroom`,
  }, landlord);
  assert.equal(roomResult.response.status, 201, JSON.stringify(roomResult.body));
  roomIds.push(roomResult.body.room.id);

  const unauthorizedRoom = await callApi('rooms', 'POST', {
    property_id: propertyId,
    name: `${suffix} unauthorized room`,
  }, otherLandlord);
  assert.equal(unauthorizedRoom.response.status, 403);

  const draft = await createDraft(landlord, propertyId, roomIds[0], '');
  assert.equal(draft.draft_room_ids[0], roomIds[0]);
  assert.equal(draft.rent_amount, 1200);
  assert.equal(draft.deposit_amount, 600);
  assert.equal(draft.tenancy_type, 'fixed');

  const landlordTenancies = await callApi('tenancies', 'GET', undefined, landlord);
  assert.ok(landlordTenancies.body.tenancies.some((item) => item.id === draft.id));
  const otherLandlordTenancies = await callApi('tenancies', 'GET', undefined, otherLandlord);
  assert.ok(!otherLandlordTenancies.body.tenancies.some((item) => item.id === draft.id));

  const tenantDraftRows = await tenant.client.from('tenancies').select('id').eq('id', draft.id);
  assert.ifError(tenantDraftRows.error);
  assert.deepEqual(tenantDraftRows.data, []);
  const draftOccupants = await admin.from('tenancy_occupants').select('id').eq('tenancy_id', draft.id);
  const draftInvitations = await admin.from('tenancy_invitations').select('id').eq('tenancy_id', draft.id);
  const draftAssignments = await admin.from('tenancy_room_assignments').select('id').eq('tenancy_id', draft.id);
  assert.deepEqual(draftOccupants.data, []);
  assert.deepEqual(draftInvitations.data, []);
  assert.deepEqual(draftAssignments.data, []);

  const invalidActivation = await callApi(`tenancies/${draft.id}/activate`, 'POST', {}, landlord);
  assert.equal(invalidActivation.response.status, 400);
  const stillDraft = await admin.from('tenancies').select('status').eq('id', draft.id).single();
  assert.equal(stillDraft.data.status, 'draft');

  const crossLandlordEdit = await callApi(`tenancies/${draft.id}`, 'PATCH', {
    status: 'draft',
    rent_amount: 900,
  }, otherLandlord);
  assert.equal(crossLandlordEdit.response.status, 403);
  const crossLandlordActivation = await callApi(`tenancies/${draft.id}/activate`, 'POST', {}, otherLandlord);
  assert.equal(crossLandlordActivation.response.status, 404);
  const crossLandlordDraft = await callApi('tenancies', 'POST', {
    status: 'draft',
    scope: 'standalone',
    property_id: propertyId,
  }, otherLandlord);
  assert.equal(crossLandlordDraft.response.status, 403);

  const today = new Date().toISOString().slice(0, 10);
  const edited = await callApi(`tenancies/${draft.id}`, 'PATCH', {
    status: 'draft',
    start_date: today,
    end_date: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
    rent_amount: 1350,
    tenancy_type: 'periodic',
    tenants: [
      { first_name: 'Prospective', last_name: 'Tenant', email: tenant.email, is_lead: true },
      { first_name: 'Second', last_name: 'Occupant', email: secondTenant.email, is_lead: false },
    ],
  }, landlord);
  assert.equal(edited.response.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.tenancy.status, 'draft');
  assert.equal(edited.body.tenancy.rent_amount, 1350);
  assert.equal(edited.body.tenancy.tenancy_type, 'periodic');
  assert.equal(edited.body.tenancy.end_date, new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10));
  assert.equal(edited.body.tenancy.draft_occupants[0].email, tenant.email);

  const directStatusWrite = await landlord.client.from('tenancies').update({ status: 'active' }).eq('id', draft.id);
  assert.ok(directStatusWrite.error, 'authenticated clients cannot bypass the activation API');

  const activated = await callApi(`tenancies/${draft.id}/activate`, 'POST', {}, landlord);
  assert.equal(activated.response.status, 200, JSON.stringify(activated.body));
  assert.equal(activated.body.tenancy.status, 'active');
  assert.equal(activated.body.invitations.length, 2);
  const activeRowsBeforeAccept = await tenant.client.from('tenancies').select('id').eq('id', draft.id);
  assert.ifError(activeRowsBeforeAccept.error);
  assert.deepEqual(activeRowsBeforeAccept.data, []);
  const canonicalOccupants = await admin.from('tenancy_occupants').select('id,user_id').eq('tenancy_id', draft.id);
  assert.equal(canonicalOccupants.data.length, 2);
  assert.ok(canonicalOccupants.data.every((occupant) => occupant.user_id === null));
  const pendingInvitations = await admin.from('tenancy_invitations').select('status').eq('tenancy_id', draft.id);
  assert.equal(pendingInvitations.data.length, 2);
  assert.ok(pendingInvitations.data.every((invitation) => invitation.status === 'pending'));

  const token = new URL(activated.body.invitations.find((invitation) => invitation.email === tenant.email).invite_link).searchParams.get('inviteToken');
  const preview = await callApi('invitations/validate', 'POST', { token });
  assert.equal(preview.response.status, 200);
  const accepted = await callApi('invitations/accept', 'POST', { token }, tenant);
  assert.equal(accepted.response.status, 200, JSON.stringify(accepted.body));
  const tenantTenancies = await callApi('tenant/tenancies', 'GET', undefined, tenant);
  assert.ok(tenantTenancies.body.tenancies.some((item) => item.id === draft.id));
  const selectedDashboard = await callApi(`tenant/dashboard?tenancy_id=${encodeURIComponent(draft.id)}`, 'GET', undefined, tenant);
  assert.equal(selectedDashboard.response.status, 200);
  assert.equal(selectedDashboard.body.tenancy.id, draft.id);
  assert.equal(selectedDashboard.body.landlord.id, landlord.id);
  const selectedContracts = await callApi(`contracts?tenancy_id=${encodeURIComponent(draft.id)}`, 'GET', undefined, tenant);
  assert.equal(selectedContracts.response.status, 200);
  const unrelatedTenantContracts = await callApi(`contracts?tenancy_id=${encodeURIComponent(draft.id)}`, 'GET', undefined, secondTenant);
  assert.equal(unrelatedTenantContracts.response.status, 404);
  const unrelatedTenantDashboard = await callApi(`tenant/dashboard?tenancy_id=${encodeURIComponent(draft.id)}`, 'GET', undefined, secondTenant);
  assert.equal(unrelatedTenantDashboard.response.status, 404);
  const activeTenancies = await callApi('tenant/tenancies', 'GET', undefined, tenant);
  const activeTenantRecord = activeTenancies.body.tenancies.find((item) => item.id === draft.id);
  assert.equal(activeTenantRecord.occupants.find((item) => item.user_id === tenant.id).is_lead, true);
  const tenantRlsRows = await tenant.client.from('tenancies').select('id').eq('id', draft.id);
  assert.ifError(tenantRlsRows.error);
  assert.deepEqual(tenantRlsRows.data.map((item) => item.id), [draft.id]);
  const unrelatedTenantRlsRows = await secondTenant.client.from('tenancies').select('id').eq('id', draft.id);
  assert.ifError(unrelatedTenantRlsRows.error);
  assert.deepEqual(unrelatedTenantRlsRows.data, []);

  const otherLandlordPropertyId = await makeProperty(otherLandlord, 'multi-landlord-property');
  const secondRelationship = await callApi('tenancies', 'POST', {
    scope: 'standalone',
    property_id: otherLandlordPropertyId,
    tenants: [{ first_name: 'Prospective', last_name: 'Tenant', email: tenant.email, is_lead: true }],
  }, otherLandlord);
  assert.equal(secondRelationship.response.status, 201, JSON.stringify(secondRelationship.body));
  tenancyIds.push(secondRelationship.body.tenancy.id);
  const secondRelationshipToken = new URL(secondRelationship.body.invitations[0].invite_link).searchParams.get('inviteToken');
  const secondAcceptance = await callApi('invitations/accept', 'POST', { token: secondRelationshipToken }, tenant);
  assert.equal(secondAcceptance.response.status, 200, JSON.stringify(secondAcceptance.body));
  const multipleRelationships = await callApi('tenant/tenancies', 'GET', undefined, tenant);
  const selectedRelationship = multipleRelationships.body.tenancies.find((item) => item.id === secondRelationship.body.tenancy.id);
  assert.ok(multipleRelationships.body.tenancies.some((item) => item.id === draft.id));
  assert.equal(selectedRelationship.landlord.id, otherLandlord.id);
  assert.equal(selectedRelationship.property.id, otherLandlordPropertyId);
  const firstLandlordTenanciesAfterLink = await callApi('tenancies', 'GET', undefined, landlord);
  const otherLandlordTenanciesAfterLink = await callApi('tenancies', 'GET', undefined, otherLandlord);
  assert.ok(firstLandlordTenanciesAfterLink.body.tenancies.some((item) => item.id === draft.id));
  assert.ok(!firstLandlordTenanciesAfterLink.body.tenancies.some((item) => item.id === secondRelationship.body.tenancy.id));
  assert.ok(otherLandlordTenanciesAfterLink.body.tenancies.some((item) => item.id === secondRelationship.body.tenancy.id));
  assert.ok(!otherLandlordTenanciesAfterLink.body.tenancies.some((item) => item.id === draft.id));
  const secondDashboard = await callApi(`tenant/dashboard?tenancy_id=${encodeURIComponent(secondRelationship.body.tenancy.id)}`, 'GET', undefined, tenant);
  assert.equal(secondDashboard.body.tenancy.id, secondRelationship.body.tenancy.id);
  assert.equal(secondDashboard.body.landlord.id, otherLandlord.id);
  const wrongRelationshipDashboard = await callApi(`tenant/dashboard?tenancy_id=${encodeURIComponent(secondRelationship.body.tenancy.id)}`, 'GET', undefined, secondTenant);
  assert.equal(wrongRelationshipDashboard.response.status, 404);

  const conflictDraft = await createDraft(landlord, propertyId, roomIds[0], `${suffix}-room-conflict@example.com`, today);
  const conflictActivation = await callApi(`tenancies/${conflictDraft.id}/activate`, 'POST', {}, landlord);
  assert.equal(conflictActivation.response.status, 409);
  const conflictInvitations = await admin.from('tenancy_invitations').select('id').eq('tenancy_id', conflictDraft.id);
  assert.deepEqual(conflictInvitations.data, []);
  const directRpc = await tenant.client.rpc('activate_draft_tenancy', {
    p_tenancy_id: conflictDraft.id,
    p_landlord_id: landlord.id,
    p_invitation_plans: [],
  });
  assert.ok(directRpc.error, 'authenticated clients cannot execute the activation RPC');

  const activePropertyId = await makeProperty(landlord, 'active-property');
  const activeCreation = await callApi('tenancies', 'POST', {
    scope: 'standalone',
    property_id: activePropertyId,
    tenants: [{ first_name: 'Existing', last_name: 'Flow', email: `${suffix}-existing-flow@example.com`, is_lead: true }],
  }, landlord);
  assert.equal(activeCreation.response.status, 201, JSON.stringify(activeCreation.body));
  assert.equal(activeCreation.body.tenancy.status, 'active');
  assert.equal(activeCreation.body.invitations.length, 1);
  tenancyIds.push(activeCreation.body.tenancy.id);
});
