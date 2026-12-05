update public.spotlights
SET meta = meta || '{"image_position_mobile": "top center"}'::jsonb
WHERE name = 'MJ Lenderman' AND month = '2026-12';
