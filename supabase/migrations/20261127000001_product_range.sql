-- Product range for the Sales page: Men's / Women's / Unisex-Kids.
--
-- A property of the product, stored on every size row of it (there is no
-- products table). The app writes all sizes of a name together; nothing
-- in the database depends on that, it is a label for analysis only.
-- Nothing about stock, orders, handovers or the Wix push reads it.
--
-- Null for non-stock lines (fees), which belong to no range.
--
-- Admin-only: it joins the identity fields in check_stock_item_update(),
-- so a helper's update touching it is refused. Service-role callers
-- (wix-import, wix-media) cannot change it on an existing row either,
-- because catalogue_only compares every column it does not name; that is
-- deliberate, an import must never reclassify a product. wix-import sets
-- it only on rows it INSERTS, which no trigger polices.

alter table stock_items
  add column product_range text
  check (product_range in ('mens', 'womens', 'unisex_kids'));

comment on column stock_items.product_range is
  'mens | womens | unisex_kids, per product (same on every size). Sales analysis only; admin-only via check_stock_item_update. Null on non-stock lines.';

-- Defaults, checked by the committee 27 Nov 2026. White Playing Shirt
-- (and its long-sleeve version) is Men's although the name does not say
-- so. A migration runs with no JWT, and check_stock_item_update() refuses
-- a JWT-less update that is not catalogue-only, so user triggers are
-- switched off for this one statement (which also leaves updated_at
-- alone: nothing about the stock line has changed).
alter table stock_items disable trigger user;

update stock_items set product_range = case
    when non_stock then null
    when name in ('White Playing Shirt', 'White Playing Shirt - Long Sleeve') then 'mens'
    when name ~* '\m(women''?s|girl''?s)\M' then 'womens'
    when name ~* '\mmen''?s\M' then 'mens'
    else 'unisex_kids'
  end;

alter table stock_items enable trigger user;

-- ---------------------------------------------------------------------
-- Only change from 20261106000001's version: product_range joins the
-- admin-only identity fields.
create or replace function check_stock_item_update()
returns trigger
language plpgsql
security definer
as $$
declare
  m members%rowtype;
  catalogue_only boolean;
begin
  catalogue_only := (
    to_jsonb(new)
      - 'image_url' - 'wix_product_url' - 'wix_product_id' - 'wix_variant_id'
      - 'price' - 'wix_listed_at' - 'updated_at'
    = to_jsonb(old)
      - 'image_url' - 'wix_product_url' - 'wix_product_id' - 'wix_variant_id'
      - 'price' - 'wix_listed_at' - 'updated_at'
  );

  select * into m from members where lower(members.email) = lower(auth.jwt() ->> 'email');

  if m.id is null then
    if catalogue_only then
      if old.wix_listed_at is not null
         and new.wix_listed_at is distinct from old.wix_listed_at then
        raise exception 'wix_listed_at is set once when a line is first listed, and never changed.';
      end if;
      return new;
    end if;
    raise exception 'Not authorised to update stock items.';
  end if;

  if m.role = 'admin' then
    return new;
  end if;

  if coalesce(current_setting('app.order_stock_change', true), '') = '1' then
    return new;
  end if;

  if new.quantity is distinct from old.quantity and not m.can_adjust_stock then
    raise exception 'Missing permission: can_adjust_stock';
  end if;

  if new.price is distinct from old.price and not m.can_change_prices then
    raise exception 'Missing permission: can_change_prices';
  end if;

  if (new.target_level is distinct from old.target_level
      or new.low_stock_alert is distinct from old.low_stock_alert)
     and not m.can_change_targets then
    raise exception 'Missing permission: can_change_targets';
  end if;

  if new.name is distinct from old.name
     or new.category is distinct from old.category
     or new.size is distinct from old.size
     or new.wix_product_id is distinct from old.wix_product_id
     or new.wix_variant_id is distinct from old.wix_variant_id
     or new.image_url is distinct from old.image_url
     or new.wix_product_url is distinct from old.wix_product_url
     or new.wix_listed_at is distinct from old.wix_listed_at
     or new.retired_at is distinct from old.retired_at
     or new.non_stock is distinct from old.non_stock
     or new.product_range is distinct from old.product_range then
    raise exception 'Only admins can change item name, category, size, range, images, Wix linking or non-stock.';
  end if;

  return new;
end;
$$;
