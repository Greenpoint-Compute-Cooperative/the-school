-- Rooms of The School (29 Nassau Ave), generated from data/rooms.json by scripts/rooms-sql.ts.
-- Capacity is unknown for now (NULL); admins set it with PUT /api/admin/rooms/:id.
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('ll-kitchen', 'LL Kitchen', 'The Refectory Kitchen', 'Kitchen', 'LL', 672, 1, 0);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('ll-g1', 'G1', 'The Workshop', 'G1', 'LL', 627, 1, 1);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('ll-g2', 'G2', 'The Studio', 'G2', 'LL', 627, 1, 2);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('ll-g3', 'G3', 'The Laboratory', 'G3', 'LL', 1096, 1, 3);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('ll-g4', 'G4', 'The Archive', 'G4', 'LL', 741, 1, 4);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('ll-loading', 'Loading Dock', 'Loading Dock', 'Loading Dock', 'LL', 777, 1, 5);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('ll-mech', 'Mechanical Room', 'Mechanical Room', 'Mechanical Room', 'LL', NULL, 0, 6);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('1-auditorium', 'Auditorium', 'The Chapter House', 'Auditorium', '1', 2926, 1, 7);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('1-stage', 'Stage', 'The Altar', 'Stage', '1', 325, 1, 8);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('1-kitchen', '1F Kitchen', 'The Servery', 'Kitchen', '1', 297, 1, 9);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('1-classroom', 'Room 1', 'The Salon', 'Class Room 1', '1', 616, 1, 10);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('1-office-lg', '1F Office (Large)', 'Office', 'Office (Large)', '1', 268, 1, 11);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('1-office-md', '1F Office (Medium)', 'Office', 'Office (Medium)', '1', 126, 1, 12);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('1-office-sm', '1F Office (Small)', 'Office', 'Office (Small)', '1', 141, 1, 13);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('2-room7', 'Room 7', 'Cell VII', 'Class Room 7', '2', 640, 1, 14);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('2-room8', 'Room 8', 'Cell VIII', 'Class Room 8', '2', 309, 1, 15);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('2-room5', 'Room 5', 'Cell V', 'Class Room 5', '2', 632, 1, 16);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('2-room4', 'Room 4', 'Cell IV', 'Class Room 4', '2', 630, 1, 17);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('2-room3', 'Room 3', 'The Scriptorium', 'Class Room 3', '2', 700, 1, 18);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('2-room2', 'Room 2', 'Cell II', 'Class Room 2', '2', 690, 1, 19);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('2-room6', 'Room 6', 'Cell VI', 'Class Room 6', '2', 317, 1, 20);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('2-office', '2F Office', 'Office', 'Office', '2', 174, 1, 21);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('roof-current', 'Roof Deck', 'The Green', 'Roof Deck (Current)', 'R', NULL, 1, 22);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('roof-future', 'Roof (future)', 'The Horizon', 'Roof (Future Expansion)', 'R', NULL, 0, 23);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('common-roof', 'Roof', 'The Crown', 'Roof', 'Common', NULL, 0, 24);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('common-stairwell', 'Stairwell', 'The Ascent', 'Stairwell', 'Common', 150, 0, 25);
INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ('common-foyer', 'Hallway', 'The Threshold', 'Hallway', 'Common', 300, 0, 26);
