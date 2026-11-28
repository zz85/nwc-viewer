/**
 * MusicXML (.musicxml / .mxl / .xml) file parser for Notably.
 *
 * Parses MusicXML into the same data shape that the NWC parser produces,
 * with all timing and pitch information already resolved so that the
 * interpreter step can be skipped.
 *
 * Supports MusicXML 3.x and 4.0 (score-partwise and score-timewise formats).
 */

import { unzip } from './zip.js'
import Fraction from './fraction.js'
import {
	DURATION_MAP, DURATION_FRACTIONS,
	CLEF_PITCH_OFFSETS, NOTE_INDEX, ACCIDENTAL_STRINGS,
	computePosition, buildKeySigToken,
	makeDurationFraction, setTiming, makeBarline, makeWholeBarRest,
	xmlText, xmlInt, xmlFloat, directChildren, forEachChildElement, toArray,
} from './music-import-utils.js'

// ---------------------------------------------------------------------------
// MusicXML-Specific Constants
// ---------------------------------------------------------------------------

/** Map MusicXML clef sign+line to internal clef name */
const CLEF_SIGN_MAP = {
	'G2': 'treble',
	'F4': 'bass',
	'C3': 'alto',
	'C4': 'tenor',
	'C1': 'alto',       // Soprano clef — approximate as alto
	'C2': 'alto',       // Mezzo-soprano — approximate as alto
	'C5': 'bass',       // Baritone — approximate as bass
	'percussion': 'percussion',
}

/** Map alter value to accidental character */
const ALTER_TO_ACCIDENTAL = { '-2': 'v', '-1': 'b', '0': '', '1': '#', '2': 'x' }

/** Map dynamics tag names to internal style numbers */
const DYNAMIC_STYLE_MAP = {
	'ppp': 0, 'pp': 1, 'p': 2, 'mp': 3,
	'mf': 4, 'f': 5, 'ff': 6, 'fff': 7,
	'sfz': 8, 'fp': 9, 'sf': 10, 'fz': 11,
}

/** Known dynamic tag names */
const DYNAMIC_NAMES = new Set([
	'ppp', 'pp', 'p', 'mp', 'mf', 'f', 'ff', 'fff',
	'sfz', 'fp', 'sf', 'fz', 'sfp', 'sffz', 'rfz',
])

// ---------------------------------------------------------------------------
// Format Detection
// ---------------------------------------------------------------------------

/**
 * Detect whether a buffer + filename represents a MusicXML file.
 * @param {ArrayBuffer} buffer
 * @param {string} [filename]
 * @returns {boolean}
 */
export function isMusicXMLFile(buffer, filename) {
	if (filename) {
		const lower = filename.toLowerCase()
		if (lower.endsWith('.musicxml') || lower.endsWith('.mxl')) return true
		if (lower.endsWith('.xml')) {
			// Ambiguous — check content
			const bytes = new Uint8Array(buffer)
			const head = new TextDecoder().decode(bytes.subarray(0, Math.min(500, bytes.length)))
			if (head.includes('<score-partwise') || head.includes('<score-timewise')) return true
			if (head.includes('<museScore')) return false
			return false
		}
	}

	// No filename — check content
	const bytes = new Uint8Array(buffer)
	if (bytes[0] === 0x50 && bytes[1] === 0x4B) {
		// ZIP — could be .mxl. We'd need to check inside, but without
		// filename context, we can't be sure. Return false and let caller
		// handle via filename.
		return false
	}

	const head = new TextDecoder().decode(bytes.subarray(0, Math.min(500, bytes.length)))
	return head.includes('<score-partwise') || head.includes('<score-timewise')
}

// ---------------------------------------------------------------------------
// Entry Point
// ---------------------------------------------------------------------------

/**
 * Parse a MusicXML file (or XML string) into internal format.
 * @param {ArrayBuffer|string} input — file bytes or XML string
 * @param {string} [filename]
 * @returns {Promise<Object>}
 */
export async function parseMusicXML(input, filename) {
	let xmlString

	if (typeof input === 'string') {
		xmlString = input
	} else {
		const bytes = new Uint8Array(input)

		// Check for ZIP (.mxl)
		if (bytes[0] === 0x50 && bytes[1] === 0x4B) {
			xmlString = await extractMXL(input)
		} else {
			xmlString = new TextDecoder().decode(bytes)
		}
	}

	const parser = new DOMParser()
	const doc = parser.parseFromString(xmlString, 'text/xml')

	// Check for parse errors (querySelector may not exist in xmldom)
	const errorEl = doc.querySelector
		? doc.querySelector('parsererror')
		: doc.getElementsByTagName('parsererror')[0]
	if (errorEl) {
		throw new Error('MusicXML parse error: ' + errorEl.textContent.substring(0, 200))
	}

	// Detect root element
	const root = doc.documentElement
	if (root.tagName === 'score-partwise') {
		return convertScorePartwise(doc)
	} else if (root.tagName === 'score-timewise') {
		return convertScoreTimewise(doc)
	} else {
		throw new Error('Unrecognized MusicXML root element: ' + root.tagName)
	}
}

// ---------------------------------------------------------------------------
// MXL (Compressed MusicXML) Extraction
// ---------------------------------------------------------------------------

/**
 * Extract the MusicXML content from a .mxl (ZIP) file.
 * @param {ArrayBuffer} buffer
 * @returns {Promise<string>}
 */
async function extractMXL(buffer) {
	const files = await unzip(buffer)

	// Try META-INF/container.xml first
	const containerData = files.get('META-INF/container.xml')
	if (containerData) {
		const containerXml = new TextDecoder().decode(containerData)
		const parser = new DOMParser()
		const containerDoc = parser.parseFromString(containerXml, 'text/xml')
		const rootfileEls = containerDoc.getElementsByTagName('rootfile')
		for (let i = 0; i < rootfileEls.length; i++) {
			const fullPath = rootfileEls[i].getAttribute('full-path')
			if (fullPath && files.has(fullPath)) {
				return new TextDecoder().decode(files.get(fullPath))
			}
		}
	}

	// Fallback: find first .musicxml or .xml file
	for (const [name, data] of files) {
		if (name.endsWith('.musicxml') || (name.endsWith('.xml') && !name.includes('META-INF'))) {
			return new TextDecoder().decode(data)
		}
	}

	throw new Error('MXL: No MusicXML file found in archive. Files: ' + [...files.keys()].join(', '))
}

// ---------------------------------------------------------------------------
// Shared Score Helpers
// ---------------------------------------------------------------------------

/** Extract header info (title, composer, etc.) from the score root element. */
function extractInfo(root) {
	const info = {
		title: '',
		author: '',
		lyricist: '',
		subtitle: '',
		copyright1: '',
		copyright2: '',
		comments: '',
	}

	const workTitle = xmlText(root, 'work-title')
	const movementTitle = xmlText(root, 'movement-title')
	info.title = workTitle || movementTitle || ''

	const idEl = root.getElementsByTagName('identification')[0]
	if (idEl) {
		const creators = idEl.getElementsByTagName('creator')
		for (let i = 0; i < creators.length; i++) {
			const type = creators[i].getAttribute('type')
			const text = creators[i].textContent.trim()
			if (type === 'composer') info.author = text
			else if (type === 'lyricist') info.lyricist = text
		}
		const rights = idEl.getElementsByTagName('rights')
		if (rights.length > 0) info.copyright1 = rights[0].textContent.trim()
		if (rights.length > 1) info.copyright2 = rights[1].textContent.trim()
	}

	// Subtitle: a <credit-words> line that is neither the title nor the
	// composer (e.g. From "5 centimeters per second"). work-title / creator
	// above don't carry it, so recover it from the engraved credits.
	const creditTexts = toArray(root.getElementsByTagName('credit-words'))
		.map(c => c.textContent.trim())
		.filter(Boolean)
	info.subtitle = creditTexts.find(t => t !== info.title && t !== info.author) || ''

	return info
}

/** Extract part-list metadata (names, MIDI info) from the score root element. */
function extractPartMetas(root) {
	const partMetas = []
	const scorePartEls = root.getElementsByTagName('score-part')
	for (let i = 0; i < scorePartEls.length; i++) {
		const sp = scorePartEls[i]
		const id = sp.getAttribute('id')
		const partName = xmlText(sp, 'part-name') || `Part ${i + 1}`
		const partAbbrev = xmlText(sp, 'part-abbreviation') || ''

		let channel = 0, patchName = 0
		const midiInstr = sp.getElementsByTagName('midi-instrument')[0]
		if (midiInstr) {
			channel = xmlInt(midiInstr, 'midi-channel', 1) - 1
			patchName = xmlInt(midiInstr, 'midi-program', 1) - 1
		}

		partMetas.push({ id, partName, partAbbrev, channel, patchName })
	}
	return partMetas
}

/** Build the final score result object. */
function buildScoreResult(root, info, staves) {
	const version = root.getAttribute('version') || '3.0'
	return {
		header: {
			version: `MusicXML ${version}`,
			company: 'MusicXML',
			product: 'MusicXML',
		},
		info,
		score: {
			// Voices of one staff are layered staves (convertPart)
			allowLayering: true,
			staves,
		},
		_source: 'musicxml',
	}
}

/**
 * Convert measure element arrays to staves, handling multi-staff parts.
 * @param {Array<Object>} partMetas - Part metadata from extractPartMetas
 * @param {Function} getMeasureEls - Function(meta, index) returning array of measure-like elements
 */
function convertPartsToStaves(partMetas, getMeasureEls) {
	const staves = []
	for (let pi = 0; pi < partMetas.length; pi++) {
		const meta = partMetas[pi]
		const measureEls = getMeasureEls(meta, pi)
		const staffCount = detectStaffCount(measureEls)

		// Each MusicXML staff becomes one layered staff per voice (see
		// convertPart); a brace spans the whole part's staves.
		const partStaves = []
		for (let s = 1; s <= staffCount; s++) {
			partStaves.push(...convertPart(measureEls, meta, pi, partMetas.length, s, staffCount))
		}
		if (staffCount > 1) {
			for (let i = 0; i < partStaves.length - 1; i++) partStaves[i].braceWithNext = true
		}
		staves.push(...partStaves)
	}
	return staves
}

// ---------------------------------------------------------------------------
// Score Conversion — Partwise
// ---------------------------------------------------------------------------

/**
 * Convert a <score-partwise> document into internal format.
 */
function convertScorePartwise(doc) {
	const root = doc.documentElement
	const info = extractInfo(root)
	const partMetas = extractPartMetas(root)

	// In partwise: root → <part> → <measure> children
	const partEls = root.getElementsByTagName('part')
	const partElMap = new Map()
	for (let i = 0; i < partEls.length; i++) {
		partElMap.set(partEls[i].getAttribute('id'), partEls[i])
	}

	const staves = convertPartsToStaves(partMetas, (meta, pi) => {
		const partEl = partElMap.get(meta.id) || partEls[pi]
		return partEl ? toArray(partEl.getElementsByTagName('measure')) : []
	})

	return buildScoreResult(root, info, staves)
}

// ---------------------------------------------------------------------------
// Score Conversion — Timewise
// ---------------------------------------------------------------------------

/**
 * Convert a <score-timewise> document into internal format.
 * Timewise structure: root → <measure> → <part> (children contain notes, etc.)
 * Each <part> element within a timewise <measure> is treated as one measure's
 * content for the corresponding part.
 */
function convertScoreTimewise(doc) {
	const root = doc.documentElement
	const info = extractInfo(root)
	const partMetas = extractPartMetas(root)

	// In timewise: root → <measure> → <part> children
	const topMeasures = directChildren(root, 'measure')

	// Build map: partId → [partElement, ...] across all measures
	const partMeasureMap = new Map()
	for (const meta of partMetas) {
		partMeasureMap.set(meta.id, [])
	}

	for (const twMeasure of topMeasures) {
		const partEls = directChildren(twMeasure, 'part')
		for (const partEl of partEls) {
			const partId = partEl.getAttribute('id')
			if (partMeasureMap.has(partId)) {
				partMeasureMap.get(partId).push(partEl)
			}
		}
	}

	const staves = convertPartsToStaves(partMetas, (meta) => {
		return partMeasureMap.get(meta.id) || []
	})

	return buildScoreResult(root, info, staves)
}

// ---------------------------------------------------------------------------
// Staff Count Detection
// ---------------------------------------------------------------------------

/**
 * Detect how many staves a part uses by scanning for <staves> in attributes
 * across an array of measure-like elements.
 * @param {Array<Element>} measureEls - Array of elements to scan
 */
function detectStaffCount(measureEls) {
	for (const el of measureEls) {
		const attrEls = el.getElementsByTagName('attributes')
		for (let i = 0; i < attrEls.length; i++) {
			const stavesText = xmlText(attrEls[i], 'staves')
			if (stavesText) {
				const n = parseInt(stavesText, 10)
				if (n > 1) return n
			}
		}
	}
	return 1
}

// ---------------------------------------------------------------------------
// Part Conversion
// ---------------------------------------------------------------------------

/**
 * Convert an array of measure-like elements to the staves of one MusicXML
 * staff: one layered staff per voice, in voice-number order.
 *
 * MusicXML writes a staff's voices one after another inside each measure,
 * stepping the cursor back with <backup>. Notably lays a staff's tokens out
 * in order, so a second voice appended after the first would come out
 * after it in x and play out of order. NWC's model for simultaneous voices
 * is layered staves (layerWithNext, drawn at the same height), which the
 * layout aligns by time, so each voice becomes its own staff here. Clefs,
 * key and time signatures and barlines go on every voice's staff;
 * directions (dynamics, tempo, pedal...) on the first one only.
 *
 * In partwise format, these are <measure> elements from a <part>.
 * In timewise format, these are <part> elements from each <measure>.
 * @param {Array<Element>} measureEls - Array of elements to process as measures
 * @param {Object} meta - Part metadata from <score-part>
 * @param {number} partIndex - Index in part list
 * @param {number} totalParts - Total number of parts
 * @param {number} staffNum - Which staff (1-indexed) for multi-staff parts
 * @param {number} staffCount - Total staves in this part
 * @returns {Array<Object>} the staff objects, one per voice
 */
function convertPart(measureEls, meta, partIndex, totalParts, staffNum, staffCount) {
	const voiceIds = collectVoices(measureEls, staffNum, staffCount)
	const voices = voiceIds.map(id => ({
		id,
		tokens: [],
		lyrics: [],
		tripletState: 0,   // 0=none, 1=start set, 2=middle, 3=end set
		tupletNum: 3,      // actual-notes of the tuplet in progress
		tupletShow: true,  // whether its numeral is shown
	}))
	const voiceById = new Map(voices.map(v => [v.id, v]))

	// Running state across measures
	const state = {
		currentClef: staffNum === 1 ? 'treble' : 'bass',
		currentClefOctave: 0,
		currentTimeSigN: 4,
		currentTimeSigD: 4,
		currentDivisions: 1,
		tickCounter: new Fraction(0, 1),
		tabCounter: new Fraction(0, 1),
		hadInitialClef: false,
		hadInitialTimeSig: false,
		hadInitialKeySig: false,
		staffNum,          // which staff we're extracting (1-indexed)
		staffCount,
		voices,
		voiceById,
		// Files that write <accidental> say which alterations are drawn
		hasAccidentalElements: measureEls.some(el => el.getElementsByTagName('accidental').length > 0),
		// Bars with no note on this staff, for the collapse boundaries
		barHasNotes: staffCount >= HIDE_EMPTY_STAVES_FROM ? measureEls.map(el => measureHasNotes(el, staffNum, staffCount)) : null,
	}

	const totalMeasures = measureEls.length

	for (let mi = 0; mi < totalMeasures; mi++) {
		convertMeasure(measureEls[mi], state, mi, totalMeasures)
	}

	return voices.map((voice, vi) => {
		// --- Ensure initial tokens exist ---
		ensureInitialTokens(state, voice.tokens)

		let staffName = staffCount > 1 ? `${meta.partName} (staff ${staffNum})` : meta.partName
		if (voices.length > 1) staffName += ` voice ${vi + 1}`

		return {
			staff_name: staffName,
			staff_label: meta.partAbbrev,
			group_name: '',
			channel: meta.channel,
			patchName: meta.patchName,

			bracketWithNext: false,
			braceWithNext: false,
			connectBarsWithNext: true,
			layerWithNext: vi < voices.length - 1,

			boundaryTop: -12,
			boundaryBottom: 12,
			endingBar: 0,
			lines: 5,
			lyrics: voice.lyrics,
			tokens: voice.tokens,
		}
	})
}

/**
 * The voices used on a staff, in numeric order: the <voice> of each note
 * on it ('1' where a note has none), so a staff with no notes has one.
 */
function collectVoices(measureEls, staffNum, staffCount) {
	const ids = new Set()
	for (const measureEl of measureEls) {
		const noteEls = measureEl.getElementsByTagName('note')
		for (let i = 0; i < noteEls.length; i++) {
			if (!noteOnStaff(noteEls[i], staffNum, staffCount)) continue
			ids.add(xmlText(noteEls[i], 'voice') || '1')
		}
	}
	if (ids.size === 0) ids.add('1')
	return [...ids].sort((a, b) => (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0) || (a < b ? -1 : 1))
}

/** Whether a note belongs to the staff being extracted (default staff 1). */
function noteOnStaff(noteEl, staffNum, staffCount) {
	if (staffCount <= 1) return true
	const staffText = xmlText(noteEl, 'staff')
	return (staffText ? parseInt(staffText, 10) : 1) === staffNum
}

/** The voice stream a note goes to: its <voice>, else the first. */
function voiceOf(noteEl, state) {
	return state.voiceById.get(xmlText(noteEl, 'voice') || '1') || state.voices[0]
}

/** Whether a measure has a pitched or unpitched note (not only rests) on the staff. */
function measureHasNotes(measureEl, staffNum, staffCount) {
	const noteEls = measureEl.getElementsByTagName('note')
	for (let i = 0; i < noteEls.length; i++) {
		const n = noteEls[i]
		if (!noteOnStaff(n, staffNum, staffCount)) continue
		if (n.getElementsByTagName('rest').length === 0) return true
	}
	return false
}

/**
 * Push a token that every voice of the staff carries (clef, key and time
 * signatures, barlines, boundaries), as its own copy on each: the layout
 * writes positions onto tokens.
 */
function pushShared(state, token) {
	const voices = state.voices
	voices[0].tokens.push(token)
	for (let i = 1; i < voices.length; i++) voices[i].tokens.push({ ...token })
}

/** The first voice's tokens, where directions and other marks go. */
function mainTokens(state) {
	return state.voices[0].tokens
}

/**
 * Give the other voices of the staff a hidden copy of a mark playback
 * reads (a dynamic, a pedal), so every layer plays at the staff's dynamic
 * while the mark is drawn once, on the first voice.
 */
function shareForPlayback(state, token) {
	if (token.type !== 'Dynamic' && token.type !== 'Pedal') return
	const voices = state.voices
	for (let i = 1; i < voices.length; i++) voices[i].tokens.push({ ...token, Visibility: 'Never' })
}

/**
 * Parts with this many staves or more hide a staff from the systems where
 * it has no notes, as MuseScore's "hide empty staves" does for the extra
 * staff of a three-staff piano part. MusicXML doesn't carry that setting,
 * and two-staff parts keep every staff, since a resting hand stays on the
 * page. Collapse marks the first empty bar of a run, EndCollapse the bar
 * the notes return in (NWC Boundary semantics, see computeCollapse).
 */
const HIDE_EMPTY_STAVES_FROM = 3

// ---------------------------------------------------------------------------
// Measure Conversion
// ---------------------------------------------------------------------------

/**
 * Convert a single <measure> element.
 */
function convertMeasure(measureEl, state, measureIndex, totalMeasures) {
	const isLastMeasure = measureIndex === totalMeasures - 1
	let hasRightBarline = false

	// The measure ends where its longest voice does (MusicXML measures
	// have no explicit length); <backup> may leave the cursor short of it
	const start = state.tickCounter.clone()
	let furthest = start.clone()
	const rightBarlines = []
	const firstIndex = state.voices.map(v => v.tokens.length)
	state.measureStart = start

	// Hide-empty-staves boundaries, first in the bar (see HIDE_EMPTY_STAVES_FROM)
	const hasNotes = state.barHasNotes
	if (hasNotes) {
		const wasEmpty = measureIndex > 0 && !hasNotes[measureIndex - 1]
		if (!hasNotes[measureIndex] && !wasEmpty) pushShared(state, makeBoundary('Collapse', state))
		else if (hasNotes[measureIndex] && wasEmpty) pushShared(state, makeBoundary('EndCollapse', state))
	}

	const nodes = measureEl.childNodes
	for (let i = 0; i < nodes.length; i++) {
		const el = nodes[i]
		if (el.nodeType !== 1) continue  // skip text nodes
		if (el.tagName === 'backup' && state.tickCounter.greaterThan(furthest)) furthest = state.tickCounter.clone()

		switch (el.tagName) {
			case 'attributes':
				handleAttributes(el, state, measureIndex)
				break
			case 'note':
				handleNote(el, state)
				break
			case 'direction': {
				// Multi-staff parts emit each direction once per staff pass;
				// route it only to the staff named in <staff> (default 1), so
				// pedal/dynamics/text aren't duplicated onto every staff.
				if (state.staffCount > 1) {
					const dirStaffText = xmlText(el, 'staff')
					const dirStaff = dirStaffText ? parseInt(dirStaffText, 10) : 1
					if (dirStaff !== state.staffNum) {
						// A dynamic is the part's: a piano's "ff" written over
						// the right hand plays in the left hand too (MuseScore's
						// default dynamic range is the part, and MusicXML doesn't
						// say otherwise). Every voice of this staff gets a hidden
						// copy that playback reads and nothing draws.
						handlePartDynamics(el, state)
						break
					}
				}
				{
					const tokens = mainTokens(state)
					const before = tokens.length
					handleDirection(el, state, tokens)
					for (let k = before; k < tokens.length; k++) shareForPlayback(state, tokens[k])
				}
				break
			}
			case 'barline': {
				const location = el.getAttribute('location') || 'right'
				if (location === 'left') {
					handleBarline(el, state, location)
				} else {
					// placed once the measure's end is known (endMeasure)
					hasRightBarline = true
					rightBarlines.push([el, location])
				}
				break
			}
			case 'forward':
				handleForward(el, state)
				break
			case 'backup':
				handleBackup(el, state)
				break
		}
	}

	if (state.tickCounter.greaterThan(furthest)) furthest = state.tickCounter.clone()
	endMeasure(state, start, furthest, measureEl.getAttribute('implicit') === 'yes')
	for (const [el, location] of rightBarlines) handleBarline(el, state, location)

	// Emit implicit barline at measure boundary (if no explicit right barline)
	if (!hasRightBarline) {
		if (isLastMeasure) {
			// Final barline (section close)
			pushShared(state, makeBarline(3, state.tickCounter, state.tabCounter))
		} else {
			// Normal barline
			pushShared(state, makeBarline(0, state.tickCounter, state.tabCounter))
		}
	}

	// Each voice's tokens in time order: a mid-bar clef or a direction met
	// after a <backup> was pushed after notes that come later in another
	// voice's stream (or, for a direction, in the first voice's).
	for (let vi = 0; vi < state.voices.length; vi++) {
		sortMeasureTokens(state.voices[vi].tokens, firstIndex[vi])
	}
}

/**
 * Where a token sorts among others at its time: barlines first (a left
 * repeat barline before the bar's key change), then items that take no
 * time (clefs, signatures, boundaries, directions), then notes and rests,
 * whose own order (grace notes before their note) the stable sort keeps.
 */
function timeRank(token) {
	if (token.type === 'Barline') return -1
	if (token.type === 'Note' || token.type === 'Chord' || token.type === 'Rest' || token.type === 'RestChord') return 1
	return 0
}

/** Stable-sort tokens[from..] by (tabValue, timeRank), in place. */
function sortMeasureTokens(tokens, from) {
	let sorted = true
	for (let i = from + 1; i < tokens.length && sorted; i++) {
		const a = tokens[i - 1], b = tokens[i]
		if (a.tabValue > b.tabValue || (a.tabValue === b.tabValue && timeRank(a) > timeRank(b))) sorted = false
	}
	if (sorted) return
	const slice = tokens.slice(from)
	slice.sort((a, b) => (a.tabValue - b.tabValue) || (timeRank(a) - timeRank(b)))
	for (let i = 0; i < slice.length; i++) tokens[from + i] = slice[i]
}

/** An NWC-style Boundary token (Collapse, EndCollapse, NewSystem) at the cursor. */
function makeBoundary(style, state) {
	return {
		type: 'Boundary',
		style,
		tickValue: state.tickCounter.value(),
		tabValue: state.tabCounter.value(),
		tabUntilValue: state.tabCounter.value(),
	}
}

/**
 * Move the counters to the end of the measure, cleaning up rounding.
 * Exporters round tuplet durations to whole divisions (a septuplet in
 * divisions of 480 can't be exact), and those slivers add up bar by bar
 * until one part's barlines drift from the others'. So a length within a
 * 32nd note of the time signature is the time signature, and any other
 * length a hair off the 64th-note grid (irregular bars, cadenzas) is put
 * on it. Pickup and other implicit measures are only grid-snapped.
 */
const MEASURE_ROUNDING = 1 / 32
const MEASURE_GRID = 64
const GRID_ROUNDING = 1 / 256

function endMeasure(state, start, end, implicit) {
	let length = end.clone().subtract(start)
	const written = new Fraction(state.currentTimeSigN || 4, state.currentTimeSigD || 4)
	const onGrid = new Fraction(Math.round(length.value() * MEASURE_GRID), MEASURE_GRID)
	if (!implicit && Math.abs(length.value() - written.value()) < MEASURE_ROUNDING) length = written
	else if (Math.abs(length.value() - onGrid.value()) < GRID_ROUNDING) length = onGrid
	const target = start.clone().add(length)
	const shift = target.clone().subtract(state.tickCounter)
	state.tickCounter.add(shift)
	state.tabCounter.add(shift)
}

// ---------------------------------------------------------------------------
// Attributes Handler
// ---------------------------------------------------------------------------

function handleAttributes(attrEl, state, measureIndex) {
	// Divisions (affects duration calculation)
	const divText = xmlText(attrEl, 'divisions')
	if (divText) {
		state.currentDivisions = parseInt(divText, 10) || 1
	}

	// Clefs — may have multiple for multi-staff parts
	const clefEls = attrEl.getElementsByTagName('clef')
	for (let i = 0; i < clefEls.length; i++) {
		const clefEl = clefEls[i]
		const clefStaffNum = parseInt(clefEl.getAttribute('number') || '1', 10)

		// Only process clefs for our staff
		if (state.staffCount > 1 && clefStaffNum !== state.staffNum) continue

		const sign = xmlText(clefEl, 'sign')
		const line = xmlText(clefEl, 'line') || '2'
		const octChange = xmlInt(clefEl, 'clef-octave-change', 0)

		let clef
		if (sign.toLowerCase() === 'percussion') {
			clef = 'percussion'
		} else {
			clef = CLEF_SIGN_MAP[sign + line] || 'treble'
		}

		let octave = 0
		if (octChange === 1) octave = 1       // 8va
		else if (octChange === -1) octave = 2  // 8vb

		state.currentClef = clef
		state.currentClefOctave = octave

		const token = {
			type: 'Clef',
			clef,
			octave,
			tickValue: state.tickCounter.value(),
			tabValue: state.tabCounter.value(),
			tabUntilValue: state.tabCounter.value(),
		}
		pushShared(state, token)

		if (measureIndex === 0) state.hadInitialClef = true
	}

	// Key signatures
	const keyEls = attrEl.getElementsByTagName('key')
	for (let i = 0; i < keyEls.length; i++) {
		const keyEl = keyEls[i]
		// Multi-staff: check number attribute
		const keyStaffNum = parseInt(keyEl.getAttribute('number') || '0', 10)
		if (keyStaffNum > 0 && state.staffCount > 1 && keyStaffNum !== state.staffNum) continue

		const fifths = xmlInt(keyEl, 'fifths', 0)
		const token = buildKeySigToken(fifths, state.currentClef, state.currentClefOctave)
		token.tickValue = state.tickCounter.value()
		token.tabValue = state.tabCounter.value()
		token.tabUntilValue = state.tabCounter.value()
		pushShared(state, token)

		if (measureIndex === 0) state.hadInitialKeySig = true
	}

	// Time signatures
	const timeEls = attrEl.getElementsByTagName('time')
	for (let i = 0; i < timeEls.length; i++) {
		const timeEl = timeEls[i]
		const beats = xmlInt(timeEl, 'beats', 4)
		const beatType = xmlInt(timeEl, 'beat-type', 4)
		const symbol = timeEl.getAttribute('symbol')

		state.currentTimeSigN = beats
		state.currentTimeSigD = beatType

		let signature
		if (symbol === 'common') signature = 'Common'
		else if (symbol === 'cut') signature = 'AllaBreve'
		else signature = `${beats}/${beatType}`

		const token = {
			type: 'TimeSignature',
			signature,
			group: beats,
			beat: beatType,
			tickValue: state.tickCounter.value(),
			tabValue: state.tabCounter.value(),
			tabUntilValue: state.tabCounter.value(),
		}
		pushShared(state, token)

		if (measureIndex === 0) state.hadInitialTimeSig = true
	}
}

// ---------------------------------------------------------------------------
// Note Handler
// ---------------------------------------------------------------------------

/** Map MusicXML <accidental> text to the accidental drawn before a note */
const ACCIDENTAL_TEXT = {
	'sharp': '#', 'flat': 'b', 'natural': 'n',
	'double-sharp': 'x', 'sharp-sharp': 'x', 'flat-flat': 'v',
	// Microtonal and bracketed forms shown as their nearest plain sign
	'natural-sharp': '#', 'natural-flat': 'b',
	'quarter-sharp': '#', 'quarter-flat': 'b',
	'three-quarters-sharp': 'x', 'three-quarters-flat': 'v',
}

function handleNote(noteEl, state) {
	const isRest = noteEl.getElementsByTagName('rest').length > 0
	const isChord = noteEl.getElementsByTagName('chord').length > 0
	const isGrace = noteEl.getElementsByTagName('grace').length > 0

	// Multi-staff: skip notes not on our staff
	if (!noteOnStaff(noteEl, state.staffNum, state.staffCount)) {
		// Advance timing for non-chord, non-grace notes/rests
		// (chord members share timing; grace notes don't advance)
		if (!isChord && !isGrace) {
			advanceTiming(noteEl, state)
		}
		return
	}

	// Each voice has its own token stream (a layered staff); the shared
	// cursor, moved by <backup>/<forward>, gives every note its time.
	const voice = voiceOf(noteEl, state)
	const tokens = voice.tokens

	// --- Duration ---
	const typeText = xmlText(noteEl, 'type')
	const dotEls = noteEl.getElementsByTagName('dot')
	const dots = dotEls.length

	let duration, durType
	if (typeText) {
		durType = typeText
		duration = DURATION_MAP[typeText] || 4
	} else if (isRest) {
		// Whole-measure rest (no <type> element)
		durType = null  // signal for whole-bar rest
		duration = 1
	} else {
		durType = 'quarter'
		duration = 4
	}

	// --- Ties ---
	let tie = 0, tieEnd = 0
	const tieEls = noteEl.getElementsByTagName('tie')
	for (let i = 0; i < tieEls.length; i++) {
		const type = tieEls[i].getAttribute('type')
		if (type === 'start') tie = 1
		if (type === 'stop') tieEnd = 1
	}

	// --- Beam ---
	let beam = 0
	const beamEls = noteEl.getElementsByTagName('beam')
	if (beamEls.length > 0) {
		const beamText = beamEls[0].textContent.trim()
		if (beamText === 'begin') beam = 1
		else if (beamText === 'continue') beam = 2
		else if (beamText === 'end') beam = 3
	}

	// --- Stem ---
	const stemText = xmlText(noteEl, 'stem')
	const stem = stemText === 'up' ? 1 : stemText === 'down' ? 2 : 0

	// --- Notations: articulations, slur, tuplet, fermata ---
	let staccato = 0, accent = 0, tenuto = 0, fermata = 0
	let slur = 0
	let triplet = 0

	const notationsEls = noteEl.getElementsByTagName('notations')
	if (notationsEls.length > 0) {
		const notationsEl = notationsEls[0]

		// Articulations
		const artsEls = notationsEl.getElementsByTagName('articulations')
		if (artsEls.length > 0) {
			const artsEl = artsEls[0]
			if (artsEl.getElementsByTagName('staccato').length) staccato = 1
			if (artsEl.getElementsByTagName('accent').length) accent = 1
			if (artsEl.getElementsByTagName('tenuto').length) tenuto = 1
			if (artsEl.getElementsByTagName('strong-accent').length) accent = 1  // marcato → accent
		}

		// Fermata
		if (notationsEl.getElementsByTagName('fermata').length) fermata = 1

		// Slur
		const slurEls = notationsEl.getElementsByTagName('slur')
		if (slurEls.length > 0) {
			const slurType = slurEls[0].getAttribute('type')
			if (slurType === 'start') slur = 1
			else if (slurType === 'stop') slur = 2
			else if (slurType === 'continue') slur = 3
		}

		// Tuplet: the outermost (number 1, or the first) of a nested set
		const tupletEls = notationsEl.getElementsByTagName('tuplet')
		if (tupletEls.length > 0) {
			let tupletEl = tupletEls[0]
			for (let i = 0; i < tupletEls.length; i++) {
				if ((tupletEls[i].getAttribute('number') || '1') === '1') { tupletEl = tupletEls[i]; break }
			}
			const tupType = tupletEl.getAttribute('type')
			if (tupType === 'start') {
				voice.tripletState = 1
				voice.tupletShow = tupletEl.getAttribute('show-number') !== 'none'
			} else if (tupType === 'stop') voice.tripletState = 3
		}
	}

	// Tuplet tracking via time-modification: the group's ratio comes with
	// each of its notes, so a group without start/stop notations still gets
	// its number.
	const timeModEl = noteEl.getElementsByTagName('time-modification')[0]
	if (timeModEl) {
		const actual = xmlInt(timeModEl, 'actual-notes', 3)
		if (voice.tripletState === 1) { triplet = 1; voice.tripletState = 2; voice.tupletNum = actual }
		else if (voice.tripletState === 3) { triplet = 3; voice.tripletState = 0 }
		else { triplet = 2; if (voice.tripletState === 0) voice.tupletNum = actual }
	}
	const tupletNum = triplet ? voice.tupletNum : undefined
	const tupletShow = triplet ? voice.tupletShow : undefined
	const hidden = noteEl.getAttribute('print-object') === 'no'

	// --- Build token ---
	if (isRest) {
		if (!durType) {
			// Whole-bar rest
			const token = makeWholeBarRest(
				state.currentTimeSigN, state.currentTimeSigD,
				state.tickCounter, state.tabCounter
			)
			token.triplet = triplet
			if (hidden) token.Visibility = 'Never'
			tokens.push(token)
		} else {
			const durFraction = noteLength(noteEl, state, durType, dots)
			const token = {
				type: 'Rest',
				position: 0,
				duration,
				dots,
				triplet,
			}
			if (tupletNum !== undefined) { token.tupletNum = tupletNum; token.tupletShow = tupletShow }
			if (hidden) token.Visibility = 'Never'
			if (!isGrace) {
				setTiming(token, durFraction, state.tickCounter, state.tabCounter)
			} else {
				token.tickValue = state.tickCounter.value()
				token.tabValue = state.tabCounter.value()
				token.tabUntilValue = state.tabCounter.value()
				token.durValue = durFraction.clone()
			}
			tokens.push(token)
		}
		return
	}

	// --- Pitched note ---
	const pitchEl = noteEl.getElementsByTagName('pitch')[0]
	if (!pitchEl) return  // Unpitched percussion, skip

	const step = xmlText(pitchEl, 'step')
	const alter = xmlInt(pitchEl, 'alter', 0)
	const octave = xmlInt(pitchEl, 'octave', 4)
	const position = computePosition(step, octave, state.currentClef, state.currentClefOctave)

	// What sounds (accidentalValue, from <alter>) and what is drawn
	// (accidental, from <accidental>, which the engraver wrote only where
	// the key signature or the bar doesn't already imply it) are separate
	// in MusicXML; a file without <accidental> elements falls back to
	// showing every alteration.
	const accidentalValue = ALTER_TO_ACCIDENTAL[String(alter)] || undefined
	const accidentalEl = noteEl.getElementsByTagName('accidental')[0]
	let accidental
	if (accidentalEl) {
		const text = accidentalEl.textContent.trim()
		accidental = ACCIDENTAL_TEXT[text] ?? (accidentalValue || '')
	} else if (state.hasAccidentalElements) {
		accidental = ''
	} else {
		accidental = accidentalValue || ''
	}

	if (isChord) {
		// This note belongs to the previous token's chord
		const prevToken = tokens[tokens.length - 1]
		if (!prevToken) return

		const newNote = {
			position,
			duration,
			dots,
			accidental,
			name: step,
			octave,
			accidentalValue,
			tie,
			tieEnd,
			slur: 0,
			beam: 0,
			stem,
			triplet: 0,
			staccato,
			accent,
			grace: isGrace ? 1 : 0,
			tenuto,
		}

		if (prevToken.type === 'Note') {
			// Convert Note → Chord
			const existingNote = {
				position: prevToken.position,
				duration: prevToken.duration,
				dots: prevToken.dots,
				accidental: prevToken.accidental,
				name: prevToken.name,
				octave: prevToken.octave,
				accidentalValue: prevToken.accidentalValue,
				tie: prevToken.tie,
				tieEnd: prevToken.tieEnd,
				slur: prevToken.slur,
				beam: prevToken.beam,
				stem: prevToken.stem,
				triplet: prevToken.triplet,
				staccato: prevToken.staccato,
				accent: prevToken.accent,
				grace: prevToken.grace,
				tenuto: prevToken.tenuto,
			}

			prevToken.type = 'Chord'
			prevToken.notes = [existingNote, newNote]
			prevToken.notes.sort((a, b) => a.position - b.position)
			prevToken.chords = prevToken.notes.length
			prevToken.lyricSyllable = prevToken.lyricSyllable || 0

			// Update chord-level props from lowest note
			const lowest = prevToken.notes[0]
			prevToken.position = lowest.position
			prevToken.name = lowest.name
			prevToken.octave = lowest.octave
			prevToken.accidental = lowest.accidental
			prevToken.accidentalValue = lowest.accidentalValue
		} else if (prevToken.type === 'Chord') {
			prevToken.notes.push(newNote)
			prevToken.notes.sort((a, b) => a.position - b.position)
			prevToken.chords = prevToken.notes.length

			const lowest = prevToken.notes[0]
			prevToken.position = lowest.position
			prevToken.name = lowest.name
			prevToken.octave = lowest.octave
			prevToken.accidental = lowest.accidental
			prevToken.accidentalValue = lowest.accidentalValue
		}
		return
	}

	// Single note (non-chord)
	const durFraction = noteLength(noteEl, state, durType || 'quarter', dots)

	const token = {
		type: 'Note',
		position,
		duration,
		dots,
		accidental,
		name: step,
		octave,
		accidentalValue,
		tie,
		tieEnd,
		slur,
		beam,
		stem,
		triplet,
		staccato,
		accent,
		grace: isGrace ? 1 : 0,
		tenuto,
		lyricSyllable: 0,
	}
	if (tupletNum !== undefined) { token.tupletNum = tupletNum; token.tupletShow = tupletShow }
	if (hidden) token.Visibility = 'Never'

	if (isGrace) {
		token.tickValue = state.tickCounter.value()
		token.tabValue = state.tabCounter.value()
		token.tabUntilValue = state.tabCounter.value()
		token.durValue = durFraction.clone()
	} else {
		setTiming(token, durFraction, state.tickCounter, state.tabCounter)
	}

	tokens.push(token)

	// --- Lyrics ---
	const lyricEls = noteEl.getElementsByTagName('lyric')
	for (let i = 0; i < lyricEls.length; i++) {
		const lyricEl = lyricEls[i]
		const verseNum = parseInt(lyricEl.getAttribute('number') || '1', 10) - 1
		const syllabic = xmlText(lyricEl, 'syllabic')
		const text = xmlText(lyricEl, 'text')
		if (!text) continue

		const prefix = (syllabic === 'middle' || syllabic === 'end') ? '-' : ''
		if (!voice.lyrics[verseNum]) voice.lyrics[verseNum] = []
		voice.lyrics[verseNum].push(prefix + text)
	}
}

/**
 * Advance the tick counter for a note/rest we're skipping (wrong staff/voice).
 */
/**
 * How long a note or rest lasts, in whole notes. Taken from its <duration>
 * over the divisions when present, which is exact for tuplets and is the
 * same measure that advanceTiming (notes on the other staff) and
 * <backup>/<forward> use, so the staves of a part stay in step. Without
 * one (grace notes), its <type> and dots, scaled by any
 * <time-modification> (3 in the time of 2…).
 */
function noteLength(noteEl, state, durType, dots) {
	const xmlDuration = parseInt(xmlText(noteEl, 'duration'), 10)
	if (xmlDuration > 0 && state.currentDivisions > 0) return new Fraction(xmlDuration, state.currentDivisions * 4)
	const frac = makeDurationFraction(durType, dots)
	const timeMod = noteEl.getElementsByTagName('time-modification')[0]
	if (timeMod) {
		const actual = xmlInt(timeMod, 'actual-notes', 1)
		const normal = xmlInt(timeMod, 'normal-notes', 1)
		if (actual > 0 && normal > 0) frac.multiply(normal, actual)
	}
	return frac
}

function advanceTiming(noteEl, state) {
	const durationText = xmlText(noteEl, 'duration')
	if (durationText) {
		const xmlDuration = parseInt(durationText, 10) || 0
		if (xmlDuration > 0 && state.currentDivisions > 0) {
			const frac = new Fraction(xmlDuration, state.currentDivisions * 4)
			state.tickCounter.add(frac)
			state.tabCounter.add(frac)
		}
	}
}

// ---------------------------------------------------------------------------
// Direction Handler
// ---------------------------------------------------------------------------

/** Hidden Dynamic tokens on every voice for a direction written on another staff of the part. */
function handlePartDynamics(dirEl, state) {
	const dynEls = dirEl.getElementsByTagName('dynamics')
	for (let i = 0; i < dynEls.length; i++) {
		const dynNodes = dynEls[i].childNodes
		for (let k = 0; k < dynNodes.length; k++) {
			if (dynNodes[k].nodeType !== 1 || !DYNAMIC_NAMES.has(dynNodes[k].tagName)) continue
			const dynName = dynNodes[k].tagName
			for (const voice of state.voices) {
				voice.tokens.push({
					type: 'Dynamic',
					dynamic: dynName,
					position: -13,
					style: DYNAMIC_STYLE_MAP[dynName] !== undefined ? DYNAMIC_STYLE_MAP[dynName] : 4,
					Visibility: 'Never',
					tickValue: state.tickCounter.value(),
					tabValue: state.tabCounter.value(),
					tabUntilValue: state.tabCounter.value(),
				})
			}
			break
		}
	}
}

/** NWC-style staff position of a direction: 11 above the staff, -13 below. */
function directionPosition(dirEl, defaultBelow) {
	const placement = dirEl.getAttribute('placement')
	const below = placement ? placement === 'below' : defaultBelow
	return below ? -13 : 11
}

function handleDirection(dirEl, state, tokens) {
	// Check for sound element (tempo)
	const soundEls = dirEl.getElementsByTagName('sound')
	let soundTempo = 0
	for (let i = 0; i < soundEls.length; i++) {
		const tempoAttr = soundEls[i].getAttribute('tempo')
		if (tempoAttr) soundTempo = parseFloat(tempoAttr)

		// Flow directions from sound attributes
		if (soundEls[i].getAttribute('fine') !== null) {
			tokens.push({
				type: 'Flow',
				style: 2,  // Fine
				tickValue: state.tickCounter.value(),
				tabValue: state.tabCounter.value(),
				tabUntilValue: state.tabCounter.value(),
			})
		}
		if (soundEls[i].getAttribute('tocoda') !== null) {
			tokens.push({
				type: 'Flow',
				style: 3,  // ToCoda
				tickValue: state.tickCounter.value(),
				tabValue: state.tabCounter.value(),
				tabUntilValue: state.tabCounter.value(),
			})
		}
		if (soundEls[i].getAttribute('dacapo') === 'yes') {
			tokens.push({
				type: 'Flow',
				style: 4,  // DaCapo
				tickValue: state.tickCounter.value(),
				tabValue: state.tabCounter.value(),
				tabUntilValue: state.tabCounter.value(),
			})
		}
		if (soundEls[i].getAttribute('dalsegno') !== null) {
			tokens.push({
				type: 'Flow',
				style: 7,  // DalSegno
				tickValue: state.tickCounter.value(),
				tabValue: state.tabCounter.value(),
				tabUntilValue: state.tabCounter.value(),
			})
		}
	}

	// Direction types
	const dirTypeEls = dirEl.getElementsByTagName('direction-type')
	for (let i = 0; i < dirTypeEls.length; i++) {
		const dtEl = dirTypeEls[i]
		const nodes = dtEl.childNodes

		for (let j = 0; j < nodes.length; j++) {
			const child = nodes[j]
			if (child.nodeType !== 1) continue

			switch (child.tagName) {
				case 'metronome': {
					const beatUnit = xmlText(child, 'beat-unit') || 'quarter'
					const perMinute = xmlText(child, 'per-minute')
					const bpm = perMinute ? parseFloat(perMinute) : soundTempo
					const hasDot = child.getElementsByTagName('beat-unit-dot').length > 0
					if (bpm) {
						const durCode = DURATION_MAP[beatUnit] || 4
						// beatDuration must be in whole-note fractions (0.25 = quarter)
						// for the audio tempo map. DURATION_MAP gives NWC codes (4 = quarter).
						let beatDur = 1 / durCode
						if (hasDot) beatDur *= 1.5
						// A heading word in the same direction (e.g. "Adagio
						// Cantabile") belongs to the tempo mark, not a separate
						// text — collect it so it reads "Adagio Cantabile (♩=65)".
						const wordEls = dirEl.getElementsByTagName('words')
						const headingWords = toArray(wordEls)
							.map(w => w.textContent.trim())
							.filter(Boolean)
							.join(' ')
						tokens.push({
							type: 'Tempo',
							position: directionPosition(dirEl, false),
							placement: 0,
							duration: Math.round(bpm),
							note: durCode,
							beatDuration: beatDur,
							text: headingWords || undefined,
							tickValue: state.tickCounter.value(),
							tabValue: state.tabCounter.value(),
							tabUntilValue: state.tabCounter.value(),
						})
					}
					// If we emitted a metronome, skip the bare sound tempo
					soundTempo = 0
					break
				}

				case 'dynamics': {
					// The first child element's tag name is the dynamic marking
					const dynNodes = child.childNodes
					for (let k = 0; k < dynNodes.length; k++) {
						if (dynNodes[k].nodeType === 1 && DYNAMIC_NAMES.has(dynNodes[k].tagName)) {
							const dynName = dynNodes[k].tagName
							tokens.push({
								type: 'Dynamic',
								dynamic: dynName,
								position: directionPosition(dirEl, true),
								style: DYNAMIC_STYLE_MAP[dynName] !== undefined ? DYNAMIC_STYLE_MAP[dynName] : 4,
								tickValue: state.tickCounter.value(),
								tabValue: state.tabCounter.value(),
								tabUntilValue: state.tabCounter.value(),
							})
							break
						}
					}
					break
				}

				case 'wedge': {
					const wedgeType = child.getAttribute('type')
					if (wedgeType === 'crescendo' || wedgeType === 'diminuendo') {
						tokens.push({
							type: 'DynamicVariance',
							style: wedgeType === 'crescendo' ? 0 : 1,
							tickValue: state.tickCounter.value(),
							tabValue: state.tabCounter.value(),
							tabUntilValue: state.tabCounter.value(),
						})
					}
					// type="stop" — no token needed, layout handles span
					break
				}

				case 'pedal': {
					const pedalType = child.getAttribute('type')
					// Normalise to NWC's SustainPedalStatus convention
					// (0 = Down / depress, 1 = Released), which typeset reads.
					// MusicXML pedal change/continue acts as a re-depress.
					tokens.push({
						type: 'Pedal',
						sustain: pedalType === 'stop' ? 1 : 0,
						pos: 8,
						placement: 0,
						tickValue: state.tickCounter.value(),
						tabValue: state.tabCounter.value(),
						tabUntilValue: state.tabCounter.value(),
					})
					break
				}

				case 'coda':
					tokens.push({
						type: 'Flow',
						style: 0,
						tickValue: state.tickCounter.value(),
						tabValue: state.tabCounter.value(),
						tabUntilValue: state.tabCounter.value(),
					})
					break

				case 'segno':
					tokens.push({
						type: 'Flow',
						style: 1,
						tickValue: state.tickCounter.value(),
						tabValue: state.tabCounter.value(),
						tabUntilValue: state.tabCounter.value(),
					})
					break

				case 'words': {
					const text = child.textContent.trim()
					// Check for known flow directions
					if (/d\.?\s*c\.?\s*al\s*coda/i.test(text)) {
						tokens.push({ type: 'Flow', style: 5,
							tickValue: state.tickCounter.value(),
							tabValue: state.tabCounter.value(),
							tabUntilValue: state.tabCounter.value() })
					} else if (/d\.?\s*s\.?\s*al\s*coda/i.test(text)) {
						tokens.push({ type: 'Flow', style: 8,
							tickValue: state.tickCounter.value(),
							tabValue: state.tabCounter.value(),
							tabUntilValue: state.tabCounter.value() })
					} else if (/d\.?\s*c\.?\s*al\s*fine/i.test(text)) {
						tokens.push({ type: 'Flow', style: 6,
							tickValue: state.tickCounter.value(),
							tabValue: state.tabCounter.value(),
							tabUntilValue: state.tabCounter.value() })
					} else if (/d\.?\s*s\.?\s*al\s*fine/i.test(text)) {
						tokens.push({ type: 'Flow', style: 9,
							tickValue: state.tickCounter.value(),
							tabValue: state.tabCounter.value(),
							tabUntilValue: state.tabCounter.value() })
					} else if (text && dirEl.getElementsByTagName('metronome').length === 0) {
						// Plain expression/character text (dolce cantabile, tenuto,
						// grazioso, animato, …). Render as italic PerformanceStyle,
						// honouring the direction's above/below placement. Words
						// paired with a metronome are left to the Tempo token so
						// the tempo heading isn't drawn twice.
						const below = dirEl.getAttribute('placement') === 'below'
						tokens.push({
							type: 'PerformanceStyle',
							text: text.replace(/\s*(-\s*)+$/, '').trim(),
							position: below ? -13 : 11,
							tickValue: state.tickCounter.value(),
							tabValue: state.tabCounter.value(),
							tabUntilValue: state.tabCounter.value(),
						})
					}
					break
				}
			}
		}
	}

	// Emit bare tempo from <sound> if no <metronome> was present
	if (soundTempo > 0) {
		tokens.push({
			type: 'Tempo',
			position: directionPosition(dirEl, false),
			placement: 0,
			duration: Math.round(soundTempo),
			note: 4,
			beatDuration: 0.25,  // quarter note in whole-note fractions
			tickValue: state.tickCounter.value(),
			tabValue: state.tabCounter.value(),
			tabUntilValue: state.tabCounter.value(),
		})
	}
}

// ---------------------------------------------------------------------------
// Barline Handler
// ---------------------------------------------------------------------------

function handleBarline(barlineEl, state, location) {
	const barStyle = xmlText(barlineEl, 'bar-style')
	const repeatEl = barlineEl.getElementsByTagName('repeat')[0]
	const endingEl = barlineEl.getElementsByTagName('ending')[0]

	let barlineCode = null

	if (repeatEl) {
		const dir = repeatEl.getAttribute('direction')
		if (dir === 'forward') {
			barlineCode = 4  // LocalRepeatOpen
		} else if (dir === 'backward') {
			barlineCode = 5  // LocalRepeatClose
		}
	} else if (barStyle) {
		switch (barStyle) {
			case 'light-light': barlineCode = 1; break      // Double
			case 'light-heavy': barlineCode = 3; break      // SectionClose
			case 'heavy-light': barlineCode = 2; break      // SectionOpen
			case 'heavy-heavy': barlineCode = 3; break      // SectionClose (approximate)
			case 'none': barlineCode = 0; break              // Hidden → normal
		}
	}

	if (barlineCode !== null) {
		const token = makeBarline(barlineCode, state.tickCounter, state.tabCounter)

		// Repeat count
		if (repeatEl) {
			const times = parseInt(repeatEl.getAttribute('times') || '2', 10)
			token.repeat = times
		}

		pushShared(state, token)
	}

	// Endings (volta brackets)
	if (endingEl) {
		const endingType = endingEl.getAttribute('type')
		const endingNumber = endingEl.getAttribute('number') || '1'

		if (endingType === 'start') {
			// Parse ending numbers into bitmask
			const numbers = endingNumber.split(/[,\s]+/).map(n => parseInt(n, 10)).filter(n => !isNaN(n))
			let bitmask = 0
			for (const n of numbers) {
				bitmask |= (1 << (n - 1))
			}

			mainTokens(state).push({
				type: 'Ending',
				repeat: bitmask,
				style: bitmask,
				tickValue: state.tickCounter.value(),
				tabValue: state.tabCounter.value(),
				tabUntilValue: state.tabCounter.value(),
			})
		}
	}
}

// ---------------------------------------------------------------------------
// Forward / Backup (Multi-Voice) — Phase 3 placeholder
// ---------------------------------------------------------------------------

function handleForward(el, state) {
	const xmlDuration = xmlInt(el, 'duration', 0)
	if (xmlDuration > 0 && state.currentDivisions > 0) {
		const frac = new Fraction(xmlDuration, state.currentDivisions * 4)
		state.tickCounter.add(frac)
		state.tabCounter.add(frac)
	}
}

/**
 * Step the cursor back for the next voice, never before the measure's
 * start: an exporter backs up by the written bar length, while the voice
 * it wrote may be a rounded tuplet short of it, and a voice begun before
 * the bar would sit before the barline. A landing within a 256th note of
 * the start is the start: the sliver is the rounding of the voice just
 * written, and would put the next voice's first note after the first
 * voice's in the layout.
 */
const BACKUP_SNAP = new Fraction(1, 256)

function handleBackup(el, state) {
	const xmlDuration = xmlInt(el, 'duration', 0)
	if (xmlDuration > 0 && state.currentDivisions > 0) {
		let frac = new Fraction(xmlDuration, state.currentDivisions * 4)
		if (state.measureStart) {
			const room = state.tickCounter.clone().subtract(state.measureStart)
			if (frac.greaterThan(room) || !room.clone().subtract(frac).greaterThanEquals(BACKUP_SNAP)) frac = room
		}
		state.tickCounter.subtract(frac)
		state.tabCounter.subtract(frac)
	}
}

// ---------------------------------------------------------------------------
// Ensure Initial Tokens
// ---------------------------------------------------------------------------

/**
 * Insert default initial clef/keysig/timesig if the file didn't provide them
 * in the first measure.
 */
function ensureInitialTokens(state, tokens) {
	let insertIdx = 0

	if (!state.hadInitialClef) {
		tokens.splice(insertIdx, 0, {
			type: 'Clef',
			clef: state.currentClef,
			octave: state.currentClefOctave,
			tickValue: 0,
			tabValue: 0,
			tabUntilValue: 0,
		})
		insertIdx++
	}

	if (!state.hadInitialKeySig) {
		const keySigToken = buildKeySigToken(0, state.currentClef, state.currentClefOctave)
		keySigToken.tickValue = 0
		keySigToken.tabValue = 0
		keySigToken.tabUntilValue = 0
		tokens.splice(insertIdx, 0, keySigToken)
		insertIdx++
	}

	if (!state.hadInitialTimeSig) {
		tokens.splice(insertIdx, 0, {
			type: 'TimeSignature',
			signature: `${state.currentTimeSigN}/${state.currentTimeSigD}`,
			group: state.currentTimeSigN,
			beat: state.currentTimeSigD,
			tickValue: 0,
			tabValue: 0,
			tabUntilValue: 0.25,
		})
	}
}
