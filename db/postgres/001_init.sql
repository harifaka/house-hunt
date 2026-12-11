-- House Hunt standalone PostgreSQL schema (idempotent migration).
-- Applied by scripts/start-infra.sh through the house-hunt-db-migrate service.
-- This is the durable replacement for the Cloudflare D1 bootstrap path when
-- DATABASE_URL is set. The Cloudflare D1 adapter remains available as a fallback.

CREATE TABLE IF NOT EXISTS houses (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT,
  asking_price DOUBLE PRECISION,
  notes TEXT,
  description TEXT,
  ai_vision_notes TEXT,
  ai_vision_status TEXT DEFAULT 'idle',
  ai_vision_error TEXT,
  ai_vision_error_code TEXT,
  ai_vision_summary TEXT,
  ai_vision_answer_count INTEGER DEFAULT 0,
  source TEXT DEFAULT 'manual',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS answers (
  id BIGSERIAL PRIMARY KEY,
  house_id TEXT NOT NULL REFERENCES houses(id) ON DELETE CASCADE,
  question_id TEXT NOT NULL,
  option_id TEXT,
  notes TEXT,
  image_path TEXT,
  image_description TEXT,
  answer_source TEXT DEFAULT 'manual',
  ai_reason TEXT,
  ai_confidence DOUBLE PRECISION,
  ai_analyzed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (house_id, question_id)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scraped_properties (
  id TEXT PRIMARY KEY,
  url TEXT UNIQUE,
  title TEXT,
  price DOUBLE PRECISION,
  price_text TEXT,
  location TEXT,
  city TEXT,
  size_sqm DOUBLE PRECISION,
  rooms INTEGER,
  description TEXT,
  property_type TEXT,
  listing_id TEXT,
  image_urls TEXT,
  scraped_data TEXT,
  llm_analysis TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS city_info (
  id TEXT PRIMARY KEY,
  city_name TEXT NOT NULL UNIQUE,
  population INTEGER,
  gdp_info TEXT,
  security_info TEXT,
  infrastructure TEXT,
  current_mayor TEXT,
  previous_mayor TEXT,
  general_info TEXT,
  extra_data TEXT,
  avg_price DOUBLE PRECISION,
  median_price DOUBLE PRECISION,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS property_reports (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  city TEXT,
  property_ids TEXT,
  city_info_id TEXT REFERENCES city_info(id),
  report_data TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_reports (
  id TEXT PRIMARY KEY,
  house_id TEXT NOT NULL REFERENCES houses(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  section_name TEXT,
  report_text TEXT,
  summary TEXT,
  lang TEXT DEFAULT 'hu',
  input_snapshot TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS image_descriptions (
  id TEXT PRIMARY KEY,
  image_hash TEXT NOT NULL UNIQUE,
  image_path TEXT NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS image_blobs (
  id TEXT PRIMARY KEY,
  filename TEXT,
  content_type TEXT,
  size INTEGER,
  data TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  level TEXT NOT NULL DEFAULT 'info',
  category TEXT NOT NULL,
  event TEXT NOT NULL,
  details TEXT,
  ip_address TEXT,
  user_agent TEXT,
  duration_ms INTEGER,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS house_images (
  id TEXT PRIMARY KEY,
  house_id TEXT NOT NULL REFERENCES houses(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  thumb_filename TEXT,
  caption TEXT,
  sort_order INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE house_images ADD COLUMN IF NOT EXISTS thumb_filename TEXT;
ALTER TABLE houses ADD COLUMN IF NOT EXISTS ai_vision_status TEXT DEFAULT 'idle';
ALTER TABLE houses ADD COLUMN IF NOT EXISTS ai_vision_error TEXT;
ALTER TABLE houses ADD COLUMN IF NOT EXISTS ai_vision_error_code TEXT;
ALTER TABLE houses ADD COLUMN IF NOT EXISTS ai_vision_summary TEXT;
ALTER TABLE houses ADD COLUMN IF NOT EXISTS ai_vision_answer_count INTEGER DEFAULT 0;
ALTER TABLE answers ADD COLUMN IF NOT EXISTS answer_source TEXT DEFAULT 'manual';
ALTER TABLE answers ADD COLUMN IF NOT EXISTS ai_reason TEXT;
ALTER TABLE answers ADD COLUMN IF NOT EXISTS ai_confidence DOUBLE PRECISION;
ALTER TABLE answers ADD COLUMN IF NOT EXISTS ai_analyzed_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS heating_calculations (
  id TEXT PRIMARY KEY,
  house_id TEXT REFERENCES houses(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  parameters TEXT NOT NULL,
  results TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS window_door_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  width DOUBLE PRECISION NOT NULL,
  height DOUBLE PRECISION NOT NULL,
  type TEXT NOT NULL DEFAULT 'double',
  u_value DOUBLE PRECISION NOT NULL DEFAULT 2.8,
  is_standard INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS energy_calculations (
  id TEXT PRIMARY KEY,
  house_id TEXT REFERENCES houses(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  parameters TEXT NOT NULL,
  results TEXT NOT NULL,
  ai_analysis TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS energy_item_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_hu TEXT,
  wattage DOUBLE PRECISION NOT NULL DEFAULT 0,
  duty_cycle DOUBLE PRECISION NOT NULL DEFAULT 100,
  daily_hours DOUBLE PRECISION NOT NULL DEFAULT 0,
  category TEXT NOT NULL DEFAULT 'other',
  is_default INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_answers_house_id ON answers (house_id);
CREATE INDEX IF NOT EXISTS idx_house_images_house_id ON house_images (house_id);
CREATE INDEX IF NOT EXISTS idx_ai_reports_house_id ON ai_reports (house_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at);

-- Default settings -----------------------------------------------------------
INSERT INTO settings (key, value) VALUES ('language', 'hu') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('app_title', 'House Hunt') ON CONFLICT (key) DO NOTHING;

-- Standard window/door templates --------------------------------------------
INSERT INTO window_door_templates (id, name, width, height, type, u_value, is_standard) VALUES
  ('std_1', 'Standard window 120×150', 1.2, 1.5, 'double', 2.8, 1),
  ('std_2', 'Standard window 90×150', 0.9, 1.5, 'double', 2.8, 1),
  ('std_3', 'Standard window 60×60', 0.6, 0.6, 'double', 2.8, 1),
  ('std_4', 'Large window 180×150', 1.8, 1.5, 'double', 2.8, 1),
  ('std_5', 'Balcony door 90×210', 0.9, 2.1, 'double', 2.8, 1),
  ('std_6', 'Front door 100×210', 1.0, 2.1, 'double', 2.8, 1),
  ('std_7', 'Double front door 140×210', 1.4, 2.1, 'double', 2.8, 1),
  ('std_8', 'Interior door 80×210', 0.8, 2.1, 'single', 5.8, 1)
ON CONFLICT (id) DO NOTHING;

-- Default energy item templates ---------------------------------------------
INSERT INTO energy_item_templates (id, name, name_hu, wattage, duty_cycle, daily_hours, category, is_default) VALUES
  ('ei_1', 'LED Ceiling Light', 'LED mennyezeti lámpa', 12, 100, 5, 'lighting', 1),
  ('ei_2', 'LED Desk Lamp', 'LED asztali lámpa', 8, 100, 4, 'lighting', 1),
  ('ei_3', 'Halogen Spotlight', 'Halogén spotlámpa', 50, 100, 3, 'lighting', 1),
  ('ei_4', 'Refrigerator', 'Hűtőszekrény', 150, 40, 24, 'kitchen', 1),
  ('ei_5', 'Freezer', 'Fagyasztó', 200, 40, 24, 'kitchen', 1),
  ('ei_6', 'Oven', 'Sütő', 2000, 50, 1, 'kitchen', 1),
  ('ei_7', 'Microwave', 'Mikrohullámú sütő', 800, 50, 0.3, 'kitchen', 1),
  ('ei_8', 'Dishwasher', 'Mosogatógép', 1800, 50, 1, 'kitchen', 1),
  ('ei_9', 'Electric Kettle', 'Vízforraló', 2000, 100, 0.2, 'kitchen', 1),
  ('ei_10', 'Coffee Machine', 'Kávéfőző', 1000, 50, 0.3, 'kitchen', 1),
  ('ei_11', 'Washing Machine', 'Mosógép', 500, 50, 1, 'laundry', 1),
  ('ei_12', 'Dryer', 'Szárítógép', 2500, 50, 1, 'laundry', 1),
  ('ei_13', 'Iron', 'Vasaló', 2000, 50, 0.5, 'laundry', 1),
  ('ei_14', 'TV (LED 55")', 'Televízió (LED 55")', 100, 100, 4, 'entertainment', 1),
  ('ei_15', 'Gaming Console (Xbox/PS)', 'Játékkonzol (Xbox/PS)', 150, 80, 3, 'entertainment', 1),
  ('ei_16', 'Desktop Computer', 'Asztali számítógép', 200, 80, 6, 'entertainment', 1),
  ('ei_17', 'Laptop', 'Laptop', 65, 80, 6, 'entertainment', 1),
  ('ei_18', 'Monitor', 'Monitor', 30, 100, 6, 'entertainment', 1),
  ('ei_19', 'Router/WiFi', 'Router/WiFi', 12, 100, 24, 'network', 1),
  ('ei_20', 'Water Heater (Electric)', 'Villanybojler', 2000, 30, 3, 'heating_cooling', 1),
  ('ei_21', 'Air Conditioner', 'Klíma', 1500, 50, 6, 'heating_cooling', 1),
  ('ei_22', 'Electric Radiator', 'Elektromos radiátor', 1500, 60, 8, 'heating_cooling', 1),
  ('ei_23', 'Vacuum Cleaner', 'Porszívó', 900, 100, 0.5, 'other', 1),
  ('ei_24', 'Hair Dryer', 'Hajszárító', 1500, 100, 0.2, 'other', 1),
  ('ei_25', 'Phone Charger', 'Telefon töltő', 20, 100, 3, 'other', 1)
ON CONFLICT (id) DO NOTHING;
