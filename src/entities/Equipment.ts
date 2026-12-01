import * as THREE from 'three';

export interface EquipmentConfig {
  id: string;
  name: string;
  description: string;
  minigameId: string;
  position: [number, number, number];
  interactionRadius: number;
  mesh: THREE.Group;
}

export function createDefaultPlaygroundEquipment(): EquipmentConfig[] {
  const equipment: EquipmentConfig[] = [];

  // 1. Swing Set
  const swingGroup = new THREE.Group();
  const poleMat = new THREE.MeshLambertMaterial({ color: 0xef4444 }); // Bright red
  const seatMat = new THREE.MeshLambertMaterial({ color: 0x1f2937 }); // Black rubber

  // A-Frame legs
  const legGeom = new THREE.CylinderGeometry(0.08, 0.08, 4.2);
  const leg1 = new THREE.Mesh(legGeom, poleMat);
  leg1.position.set(-2.5, 2.0, -0.8);
  leg1.rotation.x = 0.25;
  leg1.castShadow = true;
  swingGroup.add(leg1);

  const leg2 = new THREE.Mesh(legGeom, poleMat);
  leg2.position.set(-2.5, 2.0, 0.8);
  leg2.rotation.x = -0.25;
  leg2.castShadow = true;
  swingGroup.add(leg2);

  const leg3 = new THREE.Mesh(legGeom, poleMat);
  leg3.position.set(2.5, 2.0, -0.8);
  leg3.rotation.x = 0.25;
  leg3.castShadow = true;
  swingGroup.add(leg3);

  const leg4 = new THREE.Mesh(legGeom, poleMat);
  leg4.position.set(2.5, 2.0, 0.8);
  leg4.rotation.x = -0.25;
  leg4.castShadow = true;
  swingGroup.add(leg4);

  // Top crossbar
  const crossbarGeom = new THREE.CylinderGeometry(0.1, 0.1, 5.4);
  const crossbar = new THREE.Mesh(crossbarGeom, poleMat);
  crossbar.rotation.z = Math.PI / 2;
  crossbar.position.set(0, 4.0, 0);
  crossbar.castShadow = true;
  swingGroup.add(crossbar);

  // Swings (2 seats)
  [-1.2, 1.2].forEach((offset) => {
    const seat = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.08, 0.35), seatMat);
    seat.position.set(offset, 0.7, 0);
    seat.castShadow = true;
    swingGroup.add(seat);

    // Chains
    const chainGeom = new THREE.CylinderGeometry(0.02, 0.02, 3.3);
    const chainMat = new THREE.MeshLambertMaterial({ color: 0x9ca3af });
    const chainL = new THREE.Mesh(chainGeom, chainMat);
    chainL.position.set(offset - 0.35, 2.35, 0);
    swingGroup.add(chainL);

    const chainR = new THREE.Mesh(chainGeom, chainMat);
    chainR.position.set(offset + 0.35, 2.35, 0);
    swingGroup.add(chainR);
  });

  swingGroup.position.set(-10, 0, -8);
  equipment.push({
    id: 'eq_swings',
    name: 'Swing Set',
    description: 'Classic playground swings. Feel the pendulum physics.',
    minigameId: 'swings',
    position: [-10, 0, -8],
    interactionRadius: 4.5,
    mesh: swingGroup,
  });

  // 2. Playground Slide
  const slideGroup = new THREE.Group();
  const ladderMat = new THREE.MeshLambertMaterial({ color: 0x3b82f6 }); // Blue
  const chuteMat = new THREE.MeshLambertMaterial({ color: 0xfacc15 });  // Yellow

  // Ladder posts
  const postGeom = new THREE.CylinderGeometry(0.06, 0.06, 3.5);
  const post1 = new THREE.Mesh(postGeom, ladderMat);
  post1.position.set(-0.4, 1.75, -2.5);
  slideGroup.add(post1);
  const post2 = new THREE.Mesh(postGeom, ladderMat);
  post2.position.set(0.4, 1.75, -2.5);
  slideGroup.add(post2);

  // Platform at top
  const platform = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.1, 1.0), ladderMat);
  platform.position.set(0, 3.0, -2.0);
  slideGroup.add(platform);

  // Slide Chute (inclined box)
  const chute = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.1, 4.5), chuteMat);
  chute.position.set(0, 1.5, 0.3);
  chute.rotation.x = -0.7;
  chute.castShadow = true;
  slideGroup.add(chute);

  slideGroup.position.set(10, 0, -8);
  equipment.push({
    id: 'eq_slide',
    name: 'Tower Slide',
    description: 'High-speed downward rush with friction and momentum.',
    minigameId: 'slide',
    position: [10, 0, -8],
    interactionRadius: 4.0,
    mesh: slideGroup,
  });

  // 3. Merry-Go-Round / Roundabout
  const roundaboutGroup = new THREE.Group();
  const baseMat = new THREE.MeshLambertMaterial({ color: 0x10b981 }); // Emerald
  const barMat = new THREE.MeshLambertMaterial({ color: 0xf97316 });  // Orange

  const disc = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 2.4, 0.2, 16), baseMat);
  disc.position.y = 0.2;
  disc.receiveShadow = true;
  roundaboutGroup.add(disc);

  // Handles
  for (let i = 0; i < 4; i++) {
    const angle = (i * Math.PI) / 2;
    const handle = new THREE.Mesh(new THREE.TorusGeometry(0.6, 0.05, 8, 16, Math.PI), barMat);
    handle.position.set(Math.cos(angle) * 1.5, 0.8, Math.sin(angle) * 1.5);
    handle.rotation.y = angle;
    roundaboutGroup.add(handle);
  }

  roundaboutGroup.position.set(-8, 0, 8);
  equipment.push({
    id: 'eq_roundabout',
    name: 'Merry-Go-Round',
    description: 'Angular velocity simulator. Hold on tight!',
    minigameId: 'roundabout',
    position: [-8, 0, 8],
    interactionRadius: 4.0,
    mesh: roundaboutGroup,
  });

  // 4. Moon Buggy Ride (Spec 02 Minigame Portal)
  const buggyGroup = new THREE.Group();
  const roverMat = new THREE.MeshLambertMaterial({ color: 0xe2e8f0 }); // Lunar white
  const wheelMat = new THREE.MeshLambertMaterial({ color: 0x0f172a }); // Dark tires
  const goldMat = new THREE.MeshLambertMaterial({ color: 0xf59e0b });  // Gold foil

  // Wheels
  const wheelGeom = new THREE.CylinderGeometry(0.35, 0.35, 0.25, 12);
  const wheelOffsets = [
    [-0.9, 0.7, 0.8],
    [0.9, 0.7, 0.8],
    [-0.9, 0.7, -0.8],
    [0.9, 0.7, -0.8],
  ];
  wheelOffsets.forEach(([x, y, z]) => {
    const wheel = new THREE.Mesh(wheelGeom, wheelMat);
    wheel.rotation.z = Math.PI / 2;
    wheel.position.set(x, y, z);
    wheel.castShadow = true;
    buggyGroup.add(wheel);
  });

  // Chassis
  const chassis = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.4, 2.4), roverMat);
  chassis.position.y = 0.9;
  chassis.castShadow = true;
  buggyGroup.add(chassis);

  // Gold foil detail
  const goldDetail = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.1, 2.3), goldMat);
  goldDetail.position.y = 0.9;
  buggyGroup.add(goldDetail);

  // Dish Antenna (Gold)
  const dish = new THREE.Mesh(
    new THREE.ConeGeometry(0.4, 0.3, 8),
    new THREE.MeshLambertMaterial({ color: 0xf59e0b })
  );
  dish.position.set(0.4, 1.6, -0.6);
  dish.rotation.x = 0.5;
  dish.castShadow = true;
  buggyGroup.add(dish);

  buggyGroup.position.set(8, 0, 8);
  equipment.push({
    id: 'eq_moon_buggy',
    name: 'Moon Buggy Arcade (Spec 02)',
    description: 'Retro arcade lunar rover with 1/6th gravity bounce.',
    minigameId: 'moon-buggy',
    position: [8, 0, 8],
    interactionRadius: 4.5,
    mesh: buggyGroup,
  });

  // 5. Moonbuggy 2 (Spec 03 High-Fidelity Simulator Portal)
  const buggy2Group = new THREE.Group();
  const buggy2Mat = new THREE.MeshLambertMaterial({ color: 0xe5e7eb });
  const wheel2Geom = new THREE.CylinderGeometry(0.4, 0.4, 0.3, 16);
  const wheel2Mat = new THREE.MeshLambertMaterial({ color: 0x1f2937 });
  const gold2Mat = new THREE.MeshLambertMaterial({ color: 0xf59e0b });

  // Wheels
  const wheel2Offsets = [
    [-1.0, 0.8, 1.0],
    [1.0, 0.8, 1.0],
    [-1.0, 0.8, -1.0],
    [1.0, 0.8, -1.0],
  ];
  wheel2Offsets.forEach(([x, y, z]) => {
    const wheel = new THREE.Mesh(wheel2Geom, wheel2Mat);
    wheel.rotation.z = Math.PI / 2;
    wheel.position.set(x, y, z);
    wheel.castShadow = true;
    buggy2Group.add(wheel);
  });

  // Chassis
  const chassis2 = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.5, 2.6), buggy2Mat);
  chassis2.position.y = 1.0;
  chassis2.castShadow = true;
  buggy2Group.add(chassis2);

  // Gold Kapton foil detail
  const goldDetail2 = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.15, 2.5), gold2Mat);
  goldDetail2.position.y = 1.0;
  buggy2Group.add(goldDetail2);

  // Dish Antenna (Gold)
  const dish2 = new THREE.Mesh(
    new THREE.ConeGeometry(0.5, 0.35, 12),
    new THREE.MeshLambertMaterial({ color: 0xf59e0b })
  );
  dish2.position.set(0.4, 1.8, -0.6);
  dish2.rotation.x = 0.5;
  dish2.castShadow = true;
  buggy2Group.add(dish2);

  buggy2Group.position.set(-8, 0, 14);
  equipment.push({
    id: 'eq_moonbuggy2',
    name: 'Moonbuggy 2 Simulator (Spec 03)',
    description: 'Ultra-realistic Apollo LRV physics & photorealistic PBR regolith for GPD Win Max 2.',
    minigameId: 'moonbuggy2',
    position: [-8, 0, 14],
    interactionRadius: 4.5,
    mesh: buggy2Group,
  });

  // 6. Lunar Frontier (Spec 22 Persistent Sim)
  const lunarFrontierGroup = new THREE.Group();

  // Hexagonal launch pedestal (THREE.CylinderGeometry(2.5, 2.8, 0.4, 6))
  const pedestal = new THREE.Mesh(
    new THREE.CylinderGeometry(2.5, 2.8, 0.4, 6),
    new THREE.MeshLambertMaterial({ color: 0x334155 }) // Dark slate
  );
  pedestal.position.y = 0.2;
  pedestal.castShadow = true;
  lunarFrontierGroup.add(pedestal);

  // Lander fuselage / ascent stage cylinder (THREE.CylinderGeometry(1.2, 1.4, 2.0, 8))
  const fuselage = new THREE.Mesh(
    new THREE.CylinderGeometry(1.2, 1.4, 2.0, 8),
    new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.8, roughness: 0.3 })
  ); // Titanium
  fuselage.position.y = 1.6;
  fuselage.castShadow = true;
  lunarFrontierGroup.add(fuselage);

  // Gold Kapton foil service collar / fuel tanks (color: 0xf59e0b, metalness: 0.9, roughness: 0.2)
  const kaptonCollar = new THREE.Mesh(
    new THREE.CylinderGeometry(1.3, 1.3, 0.2, 8),
    new THREE.MeshStandardMaterial({ color: 0xf59e0b, metalness: 0.9, roughness: 0.2 })
  );
  kaptonCollar.position.y = 1.4;
  kaptonCollar.castShadow = true;
  lunarFrontierGroup.add(kaptonCollar);

  // 4 angled landing legs with footpads extending outward and down
  const lfLegGeom = new THREE.CylinderGeometry(0.1, 0.2, 1.5);
  const legMat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.7, roughness: 0.4 });

  const legOffsets = [
    [1.0, 0.6, 0.8],
    [-1.0, 0.6, 0.8],
    [0.8, 0.6, -1.0],
    [-0.8, 0.6, -1.0]
  ];

  legOffsets.forEach(([x, y, z]) => {
    const leg = new THREE.Mesh(lfLegGeom, legMat);
    leg.position.set(x, y, z);
    leg.rotation.x = Math.PI / 4;
    leg.castShadow = true;
    lunarFrontierGroup.add(leg);

    // Footpad
    const footpad = new THREE.Mesh(
      new THREE.CylinderGeometry(0.35, 0.35, 0.1, 8),
      new THREE.MeshLambertMaterial({ color: 0x1f2937 })
    );
    footpad.position.set(x, y - 0.8, z);
    footpad.castShadow = true;
    lunarFrontierGroup.add(footpad);
  });

  // Cyan glowing airlock door
  const airlockDoor = new THREE.Mesh(
    new THREE.CylinderGeometry(0.7, 0.7, 0.1, 16),
    new THREE.MeshLambertMaterial({ color: 0x06b6d4, emissive: 0x0891b2 })
  );
  airlockDoor.position.y = 1.6;
  lunarFrontierGroup.add(airlockDoor);

  // Communication antenna dish tilted up
  const lfDish = new THREE.Mesh(
    new THREE.ConeGeometry(0.3, 0.4, 16),
    new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.8, roughness: 0.3 })
  );
  lfDish.position.set(0, 2.5, 0);
  lfDish.rotation.x = 0.6;
  lfDish.castShadow = true;
  lunarFrontierGroup.add(lfDish);

  // RCS thruster quads
  const rcsGroup = new THREE.Group();
  for (let i = 0; i < 4; i++) {
    const angle = (i * Math.PI) / 2;
    const rcs = new THREE.Mesh(
      new THREE.BoxGeometry(0.2, 0.15, 0.1),
      new THREE.MeshStandardMaterial({ color: 0xf59e0b, metalness: 0.6, roughness: 0.4 })
    );
    rcs.position.set(Math.cos(angle) * 0.8, 1.5, Math.sin(angle) * 0.8);
    rcs.rotation.y = angle + Math.PI / 2;
    rcsGroup.add(rcs);
  }
  lunarFrontierGroup.add(rcsGroup);

  // Dual navigation beacon masts on top (port red 0xef4444, starboard green 0x10b981)
  const beaconPort = new THREE.Mesh(
    new THREE.CylinderGeometry(0.05, 0.05, 0.6, 8),
    new THREE.MeshLambertMaterial({ color: 0xef4444, emissive: 0x7f1d1d })
  );
  beaconPort.position.set(-0.4, 3.2, 0.3);
  lunarFrontierGroup.add(beaconPort);

  const beaconStarboard = new THREE.Mesh(
    new THREE.CylinderGeometry(0.05, 0.05, 0.6, 8),
    new THREE.MeshLambertMaterial({ color: 0x10b981, emissive: 0x064e3b })
  );
  beaconStarboard.position.set(0.4, 3.2, -0.3);
  lunarFrontierGroup.add(beaconStarboard);

  // Holographic badge ring
  const badgeRing = new THREE.Mesh(
    new THREE.TorusGeometry(0.5, 0.03, 16, 100),
    new THREE.MeshStandardMaterial({ color: 0x06b6d4, emissive: 0x0891b2, metalness: 0.9, roughness: 0.2 })
  );
  badgeRing.position.y = 3.5;
  lunarFrontierGroup.add(badgeRing);

  // Position and add to equipment
  lunarFrontierGroup.position.set(8, 0, 14);
  equipment.push({
    id: 'eq_lunar_frontier',
    name: 'Lunar Frontier (Persistent Sim)',
    description: 'Persistent multiplayer lunar economy, subterranean rail lines, and 3D exploration simulation.',
    minigameId: 'lunar-frontier',
    position: [8, 0, 14],
    interactionRadius: 4.5,
    mesh: lunarFrontierGroup,
  });

  // 7. Frontier Bounty: Dustport (Spec 41 Browser Client Portal)
  // Chrome-silver / amber retro arcade console with twin rocket-pack nozzles.
  const frontierGroup = new THREE.Group();

  // Plinth base
  const fbPlinth = new THREE.Mesh(
    new THREE.BoxGeometry(1.7, 0.25, 1.0),
    new THREE.MeshLambertMaterial({ color: 0x1c1917 }) // Dark gunmetal base
  );
  fbPlinth.position.y = 0.125;
  fbPlinth.receiveShadow = true;
  frontierGroup.add(fbPlinth);

  // Arcade cabinet cabinet body (brushed chrome silver)
  const fbCabinet = new THREE.Mesh(
    new THREE.BoxGeometry(1.4, 1.9, 0.8),
    new THREE.MeshStandardMaterial({ color: 0xb7bec4, metalness: 0.85, roughness: 0.25 })
  );
  fbCabinet.position.y = 1.2;
  fbCabinet.castShadow = true;
  frontierGroup.add(fbCabinet);

  // Amber glowing CRT screen (tilted back like a classic cabinet)
  const fbScreen = new THREE.Mesh(
    new THREE.BoxGeometry(1.1, 0.85, 0.06),
    new THREE.MeshLambertMaterial({ color: 0xf59e0b, emissive: 0x92400e })
  );
  fbScreen.position.set(0, 1.6, 0.44);
  fbScreen.rotation.x = -0.22;
  frontierGroup.add(fbScreen);

  // Marquee light bar across the top (amber)
  const fbMarquee = new THREE.Mesh(
    new THREE.BoxGeometry(1.5, 0.3, 0.55),
    new THREE.MeshLambertMaterial({ color: 0xfbbf24, emissive: 0x78350f })
  );
  fbMarquee.position.y = 2.3;
  fbMarquee.castShadow = true;
  frontierGroup.add(fbMarquee);

  // Control deck: joystick (red ball) + two amber fire buttons
  const fbStickStick = new THREE.Mesh(
    new THREE.CylinderGeometry(0.035, 0.035, 0.3),
    new THREE.MeshLambertMaterial({ color: 0x57534e })
  );
  fbStickStick.position.set(-0.35, 0.95, 0.3);
  frontierGroup.add(fbStickStick);

  const fbStickBall = new THREE.Mesh(
    new THREE.SphereGeometry(0.09, 12, 12),
    new THREE.MeshLambertMaterial({ color: 0xef4444 })
  );
  fbStickBall.position.set(-0.35, 1.12, 0.3);
  frontierGroup.add(fbStickBall);

  const fbButtonGeom = new THREE.CylinderGeometry(0.07, 0.07, 0.05, 12);
  [[0.2, 0.32], [0.45, 0.26]].forEach(([bx, bz]) => {
    const btn = new THREE.Mesh(fbButtonGeom, new THREE.MeshLambertMaterial({ color: 0xf59e0b }));
    btn.position.set(bx, 0.9, bz);
    frontierGroup.add(btn);
  });

  // Twin rocket-pack nozzles crowning the cabinet (Dustport jetpack motif)
  const fbNozzleGeom = new THREE.CylinderGeometry(0.11, 0.16, 0.35, 10);
  const fbNozzleMat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.9, roughness: 0.3 });
  [-0.35, 0.35].forEach((nx) => {
    const nozzle = new THREE.Mesh(fbNozzleGeom, fbNozzleMat);
    nozzle.position.set(nx, 2.62, -0.15);
    nozzle.castShadow = true;
    frontierGroup.add(nozzle);

    const flame = new THREE.Mesh(
      new THREE.ConeGeometry(0.1, 0.3, 10),
      new THREE.MeshLambertMaterial({ color: 0xfbbf24, emissive: 0x92400e })
    );
    flame.position.set(nx, 2.92, -0.15);
    frontierGroup.add(flame);
  });

  // Amber halo ring around the interaction zone
  const fbHalo = new THREE.Mesh(
    new THREE.TorusGeometry(1.1, 0.035, 12, 64),
    new THREE.MeshStandardMaterial({ color: 0xf59e0b, emissive: 0xb45309, metalness: 0.6, roughness: 0.3 })
  );
  fbHalo.position.y = 0.06;
  fbHalo.rotation.x = Math.PI / 2;
  frontierGroup.add(fbHalo);

  frontierGroup.position.set(0, 0, -16);
  equipment.push({
    id: 'eq_frontier_bounty',
    name: 'Frontier Bounty: Dustport (Spec 41)',
    description: 'Chrome-silver & amber arcade portal to the Dustport frontier town: jetpack flight, saloon bounties, and 5 landmark runs (:5175).',
    minigameId: 'frontier-bounty',
    position: [0, 0, -16],
    interactionRadius: 4.5,
    mesh: frontierGroup,
  });

  return equipment;
}
