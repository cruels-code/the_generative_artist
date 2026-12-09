import { COLOR_PRESETS } from './colorPickerModal.js';

/**
 * All 100 Themed AI Director Briefs (20 Colour Palettes × 5 Prompts each).
 * Each brief carries its verbatim title & persona prompt plus structured artistic
 * policy hints (modeWeights, forceRange, heightBias, spinRpmRange, targetCoverage,
 * targetMoves, placement, sequenceHint, colorStrategy) derived cleanly from the prompt.
 */
const RAW_BRIEFS_BY_PALETTE = {
  Primary: [
    ['Kindergarten Chaos', 'Pure joyful energy; use alternating high-force drops and wild pendulum swings with zero hesitation.'],
    ['Mondrian Shattered', 'Start with heavy central drops, then use high-force pendulum strikes to smash colour outward toward the edges.'],
    ['Circus Poster', 'Bold, rhythmic layers; alternate heavy body drops with fast spin-drops to build a festive target.'],
    ['Toybox Collision', 'Chaotic primary clashes; keep paint splatters distinct and punchy with medium-to-high force impacts.'],
    ['Primary Orbit', 'Build a dense central core with drops, then whip outer rings around it using high-RPM spin drops.'],
  ],
  'Vibrant Pop': [
    ['80s Arcade Carpet', 'High-energy, dense splatter everywhere; favour rapid pendulum hits and medium spin drops.'],
    ['Comic Book Action', 'Dramatic, explosive bursts; use maximum force pendulum strikes to create sharp "POW" impact lines.'],
    ['Bubblegum Pop', 'Playful, bouncy clusters; use low-to-medium drops across the canvas leaving 30% negative space.'],
    ['Warhol Remix', 'Bold, high-contrast colour blocking; drop heavily in specific quadrants rather than mixing in the center.'],
    ['Confetti Cannon', 'Light, chaotic dispersion; combine high RPM spin drops with lower paint volume for airy speckles.'],
  ],
  'Neon Dark': [
    ['Laser Tag Arena', 'Sharp, straight beams of neon cutting across the void; heavily favour high-force pendulum strikes.'],
    ['Blacklight Rave', 'Glowing central vortex; build a bright core with drops, then fling neon tendrils outward via spin drops.'],
    ['Bioluminescent Deep', 'Eerie, floating jellyfish shapes; use gentle, low-force drops with plenty of dark breathing room.'],
    ['Midnight Highway', 'Fast streaks of light; directional pendulum hits moving from one side of the frame to the other.'],
    ['Radioactive Spill', 'Toxic puddles; heavy, slow drops that pool together with minimal spinning.'],
  ],
  Vaporwave: [
    ['Mallsoft Nostalgia', 'Dreamy, hazy swirls; favour slow-to-medium RPM spin drops to blend pastel and neon tones softly.'],
    ['Aesthetic Glitch', 'Retro-futuristic tension; contrast gentle drops with sudden, violent pendulum slashes.'],
    ['Miami Sunset 1984', 'Warm-to-cool gradient flow; layer drops from top to bottom without over-spinning.'],
    ['Windows 95 Screensaver', 'Hypnotic geometric loops; repeated medium-RPM spin drops at varying forces.'],
    ['Marble Bust & Neon', 'Classic stillness interrupted by bright streaks; mostly calm drops with two final high-force pendulum hits.'],
  ],
  'Glitch RGB': [
    ['Broken CRT Monitor', 'Horizontal and vertical tearing; rely almost exclusively on high-force pendulum strikes.'],
    ['Chromatic Aberration', 'Offset double-impacts; drop one colour, then drop the next slightly off-center with similar force.'],
    ['Data Corruption', 'Frantic, unpredictable bursts; rapidly alternate between max-force swings and sudden dead drops.'],
    ['Signal Loss', 'Dense static in the center fading to empty edges; keep impacts tightly focused near the middle.'],
    ['Pixel Bleed', 'Melting screen effect; heavy drops followed by slow-RPM spins to smear the edges.'],
  ],
  'Acid Rave': [
    ['Warehouse Strobe', 'Relentless, aggressive energy; max-force pendulum hits and high-RPM spin drops only.'],
    ['Smiley Face Melt', 'Psychedelic vortex; start with heavy central drops and spin them outward into warped spirals.'],
    ['Bass Drop', 'Massive central explosion; build tension with small drops, then finish with maximum-force impacts.'],
    ['Laser Tunnel', 'Concentric rings of harsh colour; layer spin drops from high RPM down to low RPM.'],
    ['Toxic Flash', 'Jarring, high-contrast splatters; avoid blending colours—keep impacts separated across the canvas.'],
  ],
  Cyberpunk: [
    ['Rain-Slicked Alley', 'Vertical streaks and glowing reflections; combine directional pendulum strikes with dripping low-force drops.'],
    ['Cybernetic Overload', 'Industrial violence; heavy, high-force pendulum slams that splatter aggressively across the frame.'],
    ['Hologram Flicker', 'Ghostly, translucent layers; light drops and fast spin-whips leaving dark gaps visible underneath.'],
    ['High-Tech Low-Life', 'Gritty, dense layering; build a dark, heavy base with drops, then slash bright highlights over top.'],
    ['Corporate Neon', 'Precision strikes; clean, deliberate high-force hits with long pauses to preserve negative space.'],
  ],
  'Greyscale (Light)': [
    ['Morning Fog', 'Soft, atmospheric diffusion; low-force drops and gentle spin drops that blend subtly.'],
    ['Architectural Sketch', 'Structural lines and anchors; combine sharp pendulum lines with solid, grounded drops.'],
    ['Pebble Garden', 'Zen minimalism; 4 to 6 deliberate, low-to-medium drops leaving at least 60% of the canvas untouched.'],
    ['Silver Gelatin Print', 'High-contrast photography feel; balance deep dark drops with delicate, wispy pendulum flicks.'],
    ['Windblown Ash', 'Directional sweep; angled pendulum strikes pushing light greys across the canvas.'],
  ],
  'Greyscale (Dark)': [
    ['Noir Detective', 'Dramatic shadows and sharp highlights; heavy dark drops cut by one or two bright pendulum slashes.'],
    ['Obsidian & Smoke', 'Mysterious swirls; medium-RPM spin drops creating ghostly, smoky rings out of the darkness.'],
    ['Brutalist Concrete', 'Heavy, imposing mass; massive, high-force body drops clustered into a monolithic shape.'],
    ['Solar Eclipse', 'Dark center surrounded by a glowing corona; heavy central drop ringed by high-RPM spin splatters.'],
    ['Charcoal Storm', 'Chaotic, textured frenzy; relentless medium-force pendulum hits building dense, raw texture.'],
  ],
  'Ink & Paper': [
    ['Zen Calligraphy', 'Confident, single-gesture strokes; use decisive, medium-to-high force pendulum swings with high negative space.'],
    ['Rorschach Test', 'Symmetrical chaos; heavy central drops with minimal spinning to create organic inkblots.'],
    ['Spilled Fountain Pen', 'Accidental elegance; one massive central drop followed by tiny, delicate low-force flicks.'],
    ['Sumi-e Bamboo', 'Stark, expressive contrast; alternate heavy anchor drops with fast, whipping pendulum streaks.'],
    ['Noir Comic Ink', 'Gritty, raw splatter; aggressive pendulum strikes throwing fine droplets across the paper.'],
  ],
  'Red Scale': [
    ['Crime Scene', 'Violent, directional spatter; maximum-force pendulum strikes creating high-velocity arterial streaks.'],
    ['Volcanic Magma', 'Thick, molten pooling; slow, heavy drops with low-RPM spins to swirl deep reds and bright crimsons.'],
    ['Heartbeat Monitor', 'Rhythmic pulses; alternate between a heavy central drop and a sharp pendulum spike.'],
    ['Rose Petals in Wind', 'Soft, sweeping curves; gentle spin drops and low-force impacts drifting across the frame.'],
    ['Internal Rage', 'Dense, suffocating saturation; relentless, overlapping high-force hits until the canvas is heavily covered.'],
  ],
  'Blue Scale': [
    ['Riptide', 'Powerful, pulling currents; high-RPM spin drops that drag paint into deep oceanic swirls.'],
    ['Deep Sea Trench', 'Crushing, dark stillness; heavy, slow drops clustered at the bottom or center of the canvas.'],
    ['Glacial Fracture', 'Sharp, crystalline cracks; high-force pendulum strikes slicing pale blues across dark navy.'],
    ['Monsoon Rain', 'Relentless vertical movement; repeated medium-force pendulum hits from the same angle.'],
    ['Calm Lagoon', 'Peaceful, open ripples; gentle low-force drops with generous white space between impacts.'],
  ],
  'Green Scale': [
    ['Overgrown Jungle', 'Dense, tangled chaos; layer heavy drops with wild, multi-directional pendulum vines.'],
    ['Moss on Stone', 'Organic, slow growth; cluster low-force drops tightly together in one corner and slowly expand outward.'],
    ['Toxic Swamp', 'Bubbling, murky swirls; heavy drops mixed with slow-RPM spins to muddy the tones together.'],
    ['Bamboo Forest', 'Tall, clean verticality; parallel pendulum strikes with crisp, controlled force.'],
    ['Chlorophyll Burst', 'Fresh, vibrant explosion; one massive central drop followed by outward spin-drop splatters.'],
  ],
  'Gold Scale': [
    ['Kintsugi Repair', 'Precious veins of gold; use sharp, delicate pendulum strikes to "crack" across the canvas.'],
    ['Alchemist’s Crucible', 'Molten swirling liquid; medium-RPM spin drops blending dark bronzes with bright gold highlights.'],
    ['Gilded Crown', 'Regal, heavy centerpiece; concentrated high-force drops right in the middle with clean borders.'],
    ['Desert Sandstorm', 'Sweeping, granular waves; continuous medium-force pendulum strikes pushing colour across the frame.'],
    ['Sunburst', 'Radiant energy; start with a bright core drop and whip rays outward using high-RPM spin drops.'],
  ],
  'Violet Scale': [
    ['Nebula Cloud', 'Cosmic, gaseous expansion; combine soft drops with high-RPM spin drops to fling stardust outward.'],
    ['Royal Velvet', 'Rich, heavy opulence; deep, overlapping body drops with very little spinning.'],
    ['Bruised Sky', 'Stormy, dramatic tension; dark heavy drops bruised by violent, high-force pendulum streaks.'],
    ['Amethyst Geode', 'Concentric rings of colour; layer spin drops from wide, fast spins down to tight, slow centers.'],
    ['Twilight Fade', 'Quiet, minimalist transition; sparse, gentle drops drifting toward one edge of the canvas.'],
  ],
  'Pastel Studio': [
    ['Spring Meadow', 'Light, airy scatter; low-force drops across the whole canvas keeping it bright and open.'],
    ['Cotton Candy Spin', 'Soft, fluffy spirals; continuous medium-RPM spin drops blending pinks, blues, and yellows gently.'],
    ['Macaron Stack', 'Neat, deliberate pools; distinct medium-force drops placed carefully without overlapping too much.'],
    ['Easter Egg Dye', 'Marbleized swirls; heavy drops followed by very slow, gentle spin rotations.'],
    ['Playful Minimalism', 'Modern gallery aesthetic; 5 to 7 clean, balanced impacts with huge breathing room.'],
  ],
  'Earth & Clay': [
    ['Pottery Wheel', 'Literal ceramic throwing; heavy central drops immediately spun at high RPM to form clay rings.'],
    ['Tectonic Shift', 'Massive, grinding collision; max-force pendulum slams pushing heavy earth tones into each other.'],
    ['Canyon Strata', 'Layered sediment; directional pendulum passes building horizontal bands of ochre, rust, and mud.'],
    ['Cave Painting', 'Raw, primal handprints; heavy, direct body drops with zero spinning and raw, unrefined placement.'],
    ['Desert Drought', 'Cracked, sparse earth; dry-looking low-volume splatters scattered across an open canvas.'],
  ],
  Bauhaus: [
    ['Form Follows Function', 'Strict geometric balance; deliberate drops and straight pendulum lines—no messy spinning.'],
    ['Primary Tension', 'Dynamic equilibrium; balance one massive heavy drop on the left with sharp pendulum lines on the right.'],
    ['Kinetic Sculpture', 'Mechanical rhythm; alternate exact medium-force pendulum hits with controlled 90-degree spin drops.'],
    ['Modernist Poster', 'Clean, graphic impact; keep shapes bold, distinct, and surrounded by plenty of clean background.'],
    ['Industrial Rhythm', 'Repetitive, machine-like strikes; consistent force pendulum swings building a tight grid.'],
  ],
  'Thermal Heat': [
    ['Infrared Body Scan', 'Hot core cooling toward the edges; heavy white/yellow drops in the center, ringed by reds and blues.'],
    ['Wildfire', 'Uncontrolled, roaring spread; aggressive, high-force pendulum strikes sweeping from one side to the other.'],
    ['Solar Flare', 'Violent eruption; build a dense, hot drop cluster, then blast it outward with max-force pendulum hits.'],
    ['Thermal Vent', 'Rising heat plumes; medium-RPM spin drops pulling hot colours upward through cooler tones.'],
    ['Forge & Anvil', 'Sparks flying off hot metal; heavy central drops struck by high-velocity pendulum hits.'],
  ],
  'Sunset Coral': [
    ['Golden Hour Waves', 'Warm, rhythmic washing; gentle, sweeping pendulum hits layered smoothly over soft drops.'],
    ['Tropical Reef', 'Vibrant, organic clusters; lively medium-force drops grouped like coral formations with open water around them.'],
    ['Summer Heatwave', 'Hazy, glowing saturation; slow spin drops blending warm pinks, oranges, and corals together.'],
    ['Flamingo Splash', 'Graceful, sudden movement; calm, empty canvas interrupted by two or three expressive pendulum whips.'],
    ['Dusk Horizon', 'Quiet, fading light; concentrated drops along the lower half with light, airy splatters above.'],
  ],
};

function parseBriefPolicy(title, prompt) {
  const t = `${title} ${prompt}`.toLowerCase();

  // Mode affinities
  let wPend = 0.34;
  let wDrop = 0.34;
  let wSpin = 0.32;

  const mentionsPend = /pendulum|swing|strike|slash|slam|whip|flick|streak|beam|crack|spike|arterial/.test(t);
  const mentionsDrop = /drop|pool|puddle|cluster|core|centerpiece|handprint|blot|splash|pebble|macaron/.test(t);
  const mentionsSpin = /spin|rpm|vortex|orbit|swirl|spiral|ring|corona|riptide|turntable|pottery|marbleized/.test(t);

  if (mentionsPend) wPend += 0.35;
  if (mentionsDrop) wDrop += 0.35;
  if (mentionsSpin) wSpin += 0.35;

  if (/almost exclusively.*pendulum|pendulum strikes only|heavily favour.*pendulum/.test(t)) {
    wPend = 0.88; wDrop = 0.08; wSpin = 0.04;
  } else if (/no messy spinning|zero spinning|without over-spinning|minimal spinning|very little spinning/.test(t)) {
    wSpin = 0.04;
  } else if (/pendulum hits and high-rpm spin drops only/.test(t)) {
    wPend = 0.50; wDrop = 0.05; wSpin = 0.45;
  } else if (/spin drops/.test(t) && !mentionsPend) {
    wPend = 0.08;
  }

  const wSum = wPend + wDrop + wSpin;
  const modeWeights = {
    pendulum: +(wPend / wSum).toFixed(3),
    drop: +(wDrop / wSum).toFixed(3),
    spin: +(wSpin / wSum).toFixed(3),
  };

  // Force range [0..1]
  let forceRange = [0.42, 0.78];
  if (/maximum[- ]force|max[- ]force|violent|aggressive|relentless|massive/.test(t)) {
    forceRange = [0.76, 1.0];
  } else if (/high[- ]force|heavy|dramatic|explosive|smash|slam|high-velocity/.test(t)) {
    forceRange = [0.64, 0.94];
  } else if (/low[- ]force|gentle|soft|delicate|calm|quiet|light|airy|sparse|minimal/.test(t)) {
    forceRange = [0.18, 0.48];
  } else if (/low-to-medium/.test(t)) {
    forceRange = [0.22, 0.56];
  } else if (/medium-to-high/.test(t)) {
    forceRange = [0.52, 0.86];
  }

  // Pendulum impact height bias
  let heightBias = 'mid';
  if (/low-force|delicate|wispy|flick|crack|vertical/.test(t)) heightBias = 'high';
  else if (/slam|massive|heavy|arterial|low/.test(t)) heightBias = 'low';
  else if (/varying|chaotic|wild|unpredictable|alternating/.test(t)) heightBias = 'varied';

  // Spin RPM range
  let spinRpmRange = [18, 42];
  if (/high[- ]rpm|fast spin|whip|vortex|corona|riptide|pottery|confetti/.test(t)) {
    spinRpmRange = [40, 62];
  } else if (/slow[- ]rpm|very slow|gentle spin|low[- ]rpm|murky|hazy|softly/.test(t)) {
    spinRpmRange = [8, 22];
  } else if (/medium[- ]rpm/.test(t)) {
    spinRpmRange = [22, 38];
  }

  // Target coverage & move count
  let targetCoverage = 0.62;
  let targetMoves = 9;
  if (/60%.*untouched|huge breathing room|zen minimalism|minimalism/.test(t)) {
    targetCoverage = 0.34;
    targetMoves = 6;
  } else if (/30% negative space|negative space|plenty of.*breathing room|clean background|generous white space|sparse|open canvas/.test(t)) {
    targetCoverage = 0.48;
    targetMoves = 7;
  } else if (/dense|suffocating|heavily covered|everywhere|relentless|overgrown/.test(t)) {
    targetCoverage = 0.84;
    targetMoves = 13;
  }

  // Spatial placement strategy
  let placement = 'scatter';
  if (/quadrant|separated across/.test(t)) placement = 'quadrants';
  else if (/center|central|middle|core|monolithic|inkblot/.test(t)) placement = 'center';
  else if (/ring|orbit|concentric|corona|vortex/.test(t)) placement = 'rings';
  else if (/corner/.test(t)) placement = 'corner';
  else if (/bottom|lower half/.test(t)) placement = 'bottom';
  else if (/directional|one side.*to the other|same angle|parallel|horizontal|vertical|grid|strata/.test(t)) placement = 'directional';
  else if (/edge/.test(t)) placement = 'edges';

  // Sequence hint
  let sequenceHint = 'free';
  if (/start with.*drop.*then.*pendulum|drop cluster.*then.*pendulum|central drop.*struck by.*pendulum|dark.*base.*drop.*then.*slash/.test(t)) {
    sequenceHint = 'drops-then-pendulum';
  } else if (/start with.*drop.*spin|core.*drop.*then.*spin|drops.*followed by.*spin|central drop.*spin/.test(t)) {
    sequenceHint = 'drops-then-spin';
  } else if (/high rpm down to low|wide, fast spins down to tight/.test(t)) {
    sequenceHint = 'spin-high-to-low';
  } else if (/alternating.*drop.*pendulum|alternate.*drop.*pendulum|alternate.*swing.*drop/.test(t)) {
    sequenceHint = 'alternate-drop-pendulum';
  } else if (/alternate.*drop.*spin|alternate.*pendulum.*spin/.test(t)) {
    sequenceHint = 'alternate-drop-spin';
  } else if (/calm drops.*final.*pendulum|empty canvas interrupted by.*pendulum|small drops.*finish with/.test(t)) {
    sequenceHint = 'calm-then-finale';
  } else if (/offset double-impacts/.test(t)) {
    sequenceHint = 'offset-pairs';
  }

  // Color strategy
  let colorStrategy = 'cycle';
  if (/warm-to-cool|top to bottom/.test(t)) colorStrategy = 'warm-to-cool';
  else if (/dark.*base.*bright|dark.*slash.*bright|dark.*drop.*bright/.test(t)) colorStrategy = 'dark-base-bright-top';
  else if (/high-contrast|distinct|avoid blending|quadrant/.test(t)) colorStrategy = 'contrast';

  return {
    modeWeights,
    forceRange,
    heightBias,
    spinRpmRange,
    targetCoverage,
    targetMoves,
    placement,
    sequenceHint,
    colorStrategy,
  };
}

export const DIRECTOR_BRIEFS = {};
export const ALL_BRIEFS = [];

for (const preset of COLOR_PRESETS) {
  const list = RAW_BRIEFS_BY_PALETTE[preset.name] || [];
  DIRECTOR_BRIEFS[preset.name] = list.map(([title, prompt], idx) => {
    const id = `${preset.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${idx + 1}`;
    const brief = {
      id,
      palette: preset.name,
      index: idx + 1,
      title,
      prompt,
      policy: parseBriefPolicy(title, prompt),
    };
    ALL_BRIEFS.push(brief);
    return brief;
  });
}

export function getBriefsForPalette(paletteName) {
  return DIRECTOR_BRIEFS[paletteName] || DIRECTOR_BRIEFS.Primary || [];
}

export function getBriefById(id) {
  return ALL_BRIEFS.find((b) => b.id === id) || ALL_BRIEFS[0];
}

export function getPalettePreset(paletteName) {
  return COLOR_PRESETS.find((p) => p.name === paletteName) || COLOR_PRESETS[0];
}
