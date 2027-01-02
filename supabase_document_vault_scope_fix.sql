create or replace function public.validate_document_share_relationship()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  document_row public.documents%rowtype;
  tenancy_row public.tenancies%rowtype;
  eligible boolean;
begin
  select * into document_row from public.documents where id = new.document_id;
  select * into tenancy_row from public.tenancies where id = new.tenancy_id;
  if document_row.id is null or tenancy_row.id is null then
    raise exception 'Document and tenancy must exist';
  end if;
  if document_row.tenancy_id is not null and document_row.tenancy_id <> tenancy_row.id then
    raise exception 'Document is associated with a different tenancy';
  end if;
  if document_row.property_id is not null
     and tenancy_row.property_id is distinct from document_row.property_id
     and not exists (
       select 1
       from public.properties document_property
       where document_property.id = document_row.property_id
         and document_property.building_id is not null
         and (
           document_property.building_id = tenancy_row.building_id
           or exists (
             select 1 from public.properties tenancy_property
             where tenancy_property.id = tenancy_row.property_id
               and tenancy_property.building_id = document_property.building_id
           )
         )
     ) then
    raise exception 'Document property is not compatible with this tenancy';
  end if;
  if document_row.room_id is not null and not exists (
    select 1 from public.tenancy_room_assignments a
    where a.tenancy_id = tenancy_row.id and a.room_id = document_row.room_id
  ) then
    raise exception 'Document room is not associated with this tenancy';
  end if;
  if document_row.communal_area_id is not null and not exists (
    select 1 from public.communal_areas c
    where c.id = document_row.communal_area_id
      and (
        (c.property_id is not null and c.property_id = tenancy_row.property_id)
        or (c.building_id is not null and c.building_id = tenancy_row.building_id)
        or exists (
          select 1 from public.properties area_property
          where area_property.id = c.property_id
            and area_property.building_id is not null
            and area_property.building_id = tenancy_row.building_id
        )
      )
  ) then
    raise exception 'Document communal area is not associated with this tenancy';
  end if;
  if new.recipient_role = 'landlord' then
    eligible := new.recipient_id = tenancy_row.landlord_id
      and new.shared_by = document_row.user_id
      and exists (
        select 1 from public.tenancy_occupants o
        where o.tenancy_id = tenancy_row.id and o.user_id = document_row.user_id
      );
  else
    eligible := new.shared_by = tenancy_row.landlord_id
      and exists (
        select 1 from public.tenancy_occupants o
        where o.tenancy_id = tenancy_row.id and o.user_id = new.recipient_id
      )
      and document_row.user_id = tenancy_row.landlord_id;
  end if;
  if not eligible then
    raise exception 'Recipient is not eligible for this document and tenancy';
  end if;
  return new;
end;
$$;
