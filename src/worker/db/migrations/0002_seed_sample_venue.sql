-- Sample venue so a fresh room can take orders. Menu, tables and staff are
-- replaced from the manager console; the sample staff has no PIN.
INSERT INTO `meta` (`key`, `value`) VALUES
  ('service_day', date('now', '+7 hours')),
  ('service_open', '1'),
  ('ticket_counter', '0'),
  ('retention_orders_days', '90'),
  ('retention_audit_days', '180');
--> statement-breakpoint
INSERT INTO `menu_items` (`id`, `name`, `price_idr`, `category`, `sort`, `modifier_groups_json`, `updated_at`) VALUES
  ('nasi-goreng-kampung', 'Kampung Fried Rice', 42000, 'Food', 1, '[{"id":"pedas","name":"Spice level","required":true,"multi":false,"options":[{"id":"tidak-pedas","name":"Not spicy","priceDeltaIdr":0},{"id":"pedas-sedang","name":"Medium spicy","priceDeltaIdr":0},{"id":"extra-pedas","name":"Extra spicy","priceDeltaIdr":0}]},{"id":"tambahan","name":"Add-ons","required":false,"multi":true,"options":[{"id":"telur-ceplok","name":"Fried egg","priceDeltaIdr":5000},{"id":"tanpa-bawang","name":"No onions","priceDeltaIdr":0}]}]', unixepoch() * 1000),
  ('ayam-bakar-madu', 'Honey Grilled Chicken', 56000, 'Food', 2, '[{"id":"sambal","name":"Sambal","required":false,"multi":false,"options":[{"id":"sambal-terpisah","name":"Sambal on the side","priceDeltaIdr":0},{"id":"tanpa-sambal","name":"No sambal","priceDeltaIdr":0}]},{"id":"nasi","name":"Rice","required":false,"multi":false,"options":[{"id":"nasi-setengah","name":"Half rice","priceDeltaIdr":0},{"id":"nasi-tambah","name":"Extra rice","priceDeltaIdr":6000}]}]', unixepoch() * 1000),
  ('mie-goreng-jawa', 'Javanese Fried Noodles', 38000, 'Food', 3, '[{"id":"pedas","name":"Spice level","required":true,"multi":false,"options":[{"id":"tidak-pedas","name":"Not spicy","priceDeltaIdr":0},{"id":"pedas-sedang","name":"Medium spicy","priceDeltaIdr":0},{"id":"extra-pedas","name":"Extra spicy","priceDeltaIdr":0}]}]', unixepoch() * 1000),
  ('sate-ayam', 'Chicken Satay', 48000, 'Food', 4, '[{"id":"saus","name":"Sauce","required":false,"multi":false,"options":[{"id":"saus-terpisah","name":"Sauce on the side","priceDeltaIdr":0}]},{"id":"lontong","name":"Rice cake","required":false,"multi":false,"options":[{"id":"tanpa-lontong","name":"No rice cake","priceDeltaIdr":0}]}]', unixepoch() * 1000),
  ('soto-ayam', 'Chicken Soto Soup', 35000, 'Food', 5, '[{"id":"tambahan","name":"Add-ons","required":false,"multi":true,"options":[{"id":"tanpa-seledri","name":"No celery","priceDeltaIdr":0},{"id":"telur-rebus","name":"Boiled egg","priceDeltaIdr":4000}]}]', unixepoch() * 1000),
  ('kentang-goreng', 'French Fries', 24000, 'Snacks', 6, '[{"id":"saus","name":"Sauce","required":false,"multi":false,"options":[{"id":"saus-terpisah","name":"Sauce on the side","priceDeltaIdr":0},{"id":"tanpa-saus","name":"No sauce","priceDeltaIdr":0}]}]', unixepoch() * 1000),
  ('tahu-crispy', 'Crispy Tofu', 22000, 'Snacks', 7, '[{"id":"sambal","name":"Sambal","required":false,"multi":false,"options":[{"id":"sambal-terpisah","name":"Sambal on the side","priceDeltaIdr":0},{"id":"tanpa-sambal","name":"No sambal","priceDeltaIdr":0}]}]', unixepoch() * 1000),
  ('pisang-goreng', 'Fried Banana', 20000, 'Snacks', 8, '[]', unixepoch() * 1000),
  ('es-teh-lemon', 'Iced Lemon Tea', 18000, 'Drinks', 9, '[{"id":"gula","name":"Sugar","required":false,"multi":false,"options":[{"id":"sedikit-gula","name":"Less sugar","priceDeltaIdr":0},{"id":"tanpa-gula","name":"No sugar","priceDeltaIdr":0}]},{"id":"es","name":"Ice","required":false,"multi":false,"options":[{"id":"tanpa-es","name":"No ice","priceDeltaIdr":0}]}]', unixepoch() * 1000),
  ('kopi-susu-aren', 'Palm Sugar Iced Latte', 26000, 'Drinks', 10, '[{"id":"suhu","name":"Temperature","required":true,"multi":false,"options":[{"id":"dingin","name":"Iced","priceDeltaIdr":0},{"id":"panas","name":"Hot","priceDeltaIdr":0}]},{"id":"gula","name":"Sugar","required":false,"multi":false,"options":[{"id":"sedikit-gula","name":"Less sugar","priceDeltaIdr":0}]}]', unixepoch() * 1000),
  ('jus-jeruk', 'Orange Juice', 24000, 'Drinks', 11, '[{"id":"gula","name":"Sugar","required":false,"multi":false,"options":[{"id":"tanpa-gula","name":"No sugar","priceDeltaIdr":0}]},{"id":"es","name":"Ice","required":false,"multi":false,"options":[{"id":"tanpa-es","name":"No ice","priceDeltaIdr":0}]}]', unixepoch() * 1000),
  ('air-mineral', 'Mineral Water', 8000, 'Drinks', 12, '[]', unixepoch() * 1000);
--> statement-breakpoint
INSERT INTO `tables` (`id`, `label`, `sort`) VALUES
  ('t01', 'Table 1', 1), ('t02', 'Table 2', 2), ('t03', 'Table 3', 3),
  ('t04', 'Table 4', 4), ('t05', 'Table 5', 5), ('t06', 'Table 6', 6),
  ('t07', 'Table 7', 7), ('t08', 'Table 8', 8), ('t09', 'Table 9', 9),
  ('t10', 'Table 10', 10), ('t11', 'Table 11', 11), ('t12', 'Table 12', 12),
  ('t13', 'Table 13', 13), ('t14', 'Table 14', 14), ('t15', 'Table 15', 15);
--> statement-breakpoint
INSERT INTO `staff` (`id`, `name`, `role`) VALUES
  ('sample-waiter', 'Sample Staff', 'waiter');
