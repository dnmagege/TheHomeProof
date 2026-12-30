drop policy if exists "documents_select" on public.documents;
drop policy if exists "tenants_read_linked_documents" on public.documents;
drop policy if exists "documents_insert" on public.documents;
drop policy if exists "landlords_manage_documents" on public.documents;

create policy documents_select_scoped
on public.documents for select to authenticated
using (
  user_id = (select auth.uid())
  or exists (
    select 1
    from public.properties p
    where p.id = documents.property_id
      and p.landlord_id = (select auth.uid())
  )
  or exists (
    select 1
    from public.tenancies t
    where t.id = documents.tenancy_id
      and t.landlord_id = (select auth.uid())
  )
  or (
    documents.shared_with_tenant = true
    and exists (
      select 1
      from public.tenancy_occupants o
      join public.tenancies t on t.id = o.tenancy_id
      where o.user_id = (select auth.uid())
        and (
          (documents.tenancy_id is not null and t.id = documents.tenancy_id)
          or (
            documents.tenancy_id is null
            and documents.property_id is not null
            and t.property_id = documents.property_id
          )
        )
    )
  )
);

create policy documents_insert_scoped
on public.documents for insert to authenticated
with check (
  user_id = (select auth.uid())
  and (
    (
      shared_with_tenant = false
      and shared_by is null
      and (
        (property_id is null and tenancy_id is null)
        or exists (
          select 1
          from public.properties p
          where p.id = documents.property_id
            and p.landlord_id = (select auth.uid())
            and (
              documents.tenancy_id is null
              or exists (
                select 1 from public.tenancies t
                where t.id = documents.tenancy_id
                  and (t.property_id = p.id or (p.building_id is not null and t.building_id = p.building_id))
              )
            )
        )
        or exists (
          select 1
          from public.tenancies t
          where t.id = documents.tenancy_id
            and t.landlord_id = (select auth.uid())
            and (documents.property_id is null or t.property_id = documents.property_id)
        )
        or exists (
          select 1
          from public.tenancy_occupants o
          join public.tenancies t on t.id = o.tenancy_id
          where o.user_id = (select auth.uid())
            and t.id = documents.tenancy_id
            and (documents.property_id is null or t.property_id = documents.property_id)
        )
      )
    )
    or (
      shared_with_tenant = true
      and shared_by = (select auth.uid())
      and (
        exists (
          select 1
          from public.properties p
          where p.id = documents.property_id
            and p.landlord_id = (select auth.uid())
            and (
              documents.tenancy_id is null
              or exists (
                select 1 from public.tenancies t
                where t.id = documents.tenancy_id
                  and (t.property_id = p.id or (p.building_id is not null and t.building_id = p.building_id))
              )
            )
        )
        or exists (
          select 1
          from public.tenancies t
          where t.id = documents.tenancy_id
            and t.landlord_id = (select auth.uid())
            and (documents.property_id is null or t.property_id = documents.property_id)
        )
      )
    )
  )
);

create policy documents_update_landlord
on public.documents for update to authenticated
using (
  exists (
    select 1 from public.properties p
    where p.id = documents.property_id
      and p.landlord_id = (select auth.uid())
  )
  or exists (
    select 1 from public.tenancies t
    where t.id = documents.tenancy_id
      and t.landlord_id = (select auth.uid())
  )
)
with check (
  exists (
    select 1 from public.properties p
    where p.id = documents.property_id
      and p.landlord_id = (select auth.uid())
  )
  or exists (
    select 1 from public.tenancies t
    where t.id = documents.tenancy_id
      and t.landlord_id = (select auth.uid())
  )
);

create policy documents_delete_owner_or_landlord
on public.documents for delete to authenticated
using (
  user_id = (select auth.uid())
  or exists (
    select 1 from public.properties p
    where p.id = documents.property_id
      and p.landlord_id = (select auth.uid())
  )
  or exists (
    select 1 from public.tenancies t
    where t.id = documents.tenancy_id
      and t.landlord_id = (select auth.uid())
  )
);
