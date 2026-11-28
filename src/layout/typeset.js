import { getFontSize, getFontSizeSetting, setEngravingFontSize, DEFAULT_FONT_SIZE, getZoomLevel, getLayoutMode, getShowHiddenItems, getPageDimensions, getPageMargins, getPageViewMode, getMusicTextFamily, getMusicFont, MUSIC_FONTS, getSpacingModel, getSpringDensity, getRodSpringBalance, getDurationProportionality } from '../constants.js'
import { layoutBeaming } from './beams.js'
import { layoutTies } from './ties.js'
import { resizeToFit, DynamicMarking, ArticulationMark, Hairpin, VoltaBracket, TupletBracket, Glyph, PartialTie, getCode, glyphPathGet } from '../drawing.js'
import { CLEF_LEFT_MARGIN, AFTER_CLEF_GAP, AFTER_KEYSIG_GAP, AFTER_TIMESIG_GAP, AFTER_BARLINE_GAP, BARLINE_NOTE_EXTRA, headerGap } from '../engraving-rules.js'

// based on nwc music json representation,
// attempt to convert them to symbols to be drawn.
// also make weak attempt to lay them out

// music json -> draw symbols. interpretation? translation? engrave? typeset? layout? drawing?

/**
 * TODOs
 * - triplets
 * - dynamics
 */
const X_STRETCH = 1.0

/**
 * StaveCursor keeps score of something ?
 */
class StaveCursor {
	constructor(stave, staveIndex) {
		this.tokenIndex = -1
		this.staveIndex = staveIndex
		// Left margin: scroll mode starts one fontSize from canvas edge, plus
		// room for staff labels; wrap and page modes use 0 (reflow adds its
		// own margins and label indents).
		var leftEdge = getLayoutMode() === 'scroll' ? getFontSize() + scrollLabelIndent : 0
		this.lastBarline = leftEdge
		// Stave-to-clef gap (standard engraving: 0.75 staff-space).
		this.staveX = leftEdge + getFontSize() * headerGap(CLEF_LEFT_MARGIN)
		this.stave = stave
		this.tokens = stave.tokens
	}

	peek() {
		return this.tokens[this.tokenIndex + 1]
	}

	hasNext() {
		return this.tokenIndex + 1 < this.tokens.length
	}

	next(func) {
		const tokenIndex = this.incTokenIndex()
		const token = this.tokens[tokenIndex]

		this.lastPadRight = 0
		func(token, tokenIndex, this.staveIndex, this)
	}

	incStaveX(inc) {
		this.staveX += inc
	}

	/* assign padding to previous token */
	tokenPadRight(pad) {
		this.lastPadRight = pad
		// this.incStaveX(pad);
	}

	/* position a drawing object to the current x position of this cursor */
	posGlyph(glyph) {
		glyph.moveTo(this.staveX, getStaffY(this.staveIndex))
	}

	incTokenIndex() {
		return ++this.tokenIndex
	}

	updateBarline() {
		this.lastBarline = this.staveX
		this._afterBarline = true
	}
}

import { TickTracker } from './tick-tracker.js'

const tickTracker = new TickTracker(X_STRETCH)
let absCounter = 0
let drawing // placeholder for drawing system
let info // running debug info

/**
 * Boundaries for the line breaker, closed at the end of the music.  The final
 * bar usually has no barline token (its ending barline is drawn by the layout),
 * so without a terminal entry the breaker never sees its width and the last
 * system can come out far wider than the page.  When the first staff's last
 * barline already closes the music (notes and rests all come before it), it is
 * left as the end: a terminal entry there would only cover the padding after
 * it, and a forced break on that barline would leave an empty last system.
 * The terminal entry is only ever the end of the last system, never a break,
 * so every boundaryIndex the breaker returns still indexes `boundaries`.
 */
function withEndBoundary(boundaries, staves, endX) {
	var last = boundaries[boundaries.length - 1]
	if (!last || endX <= last.x + 1) return boundaries
	var tokens = staves[0]?.tokens || []
	var musicAfter = tokens.slice(last.tokenIndex + 1).some(function(t) {
		return t.type === 'Note' || t.type === 'Chord' || t.type === 'Rest' || t.type === 'RestChord'
	})
	if (!musicAfter) return boundaries
	return boundaries.concat({ x: endX, tokenIndex: -1, systemBreak: false, measure: last.measure, startsBar: false, terminal: true })
}

/**
 * Collects barline X positions from the first staff to identify measure boundaries.
 * Returns an array of { x, tokenIndex, systemBreak } for each barline.
 */
function collectMeasureBoundaries(staves) {
	// Use the first stave (index 0) as the reference for measure boundaries.
	// All staves share the same barline positions due to TickTracker alignment.
	// `measure` is the number of the bar that starts after each barline
	const tokens = staves[0]?.tokens || []
	const boundaries = []
	const counter = measureCounter()
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]
		const startsBar = counter(token)
		if (token.type === 'Barline' && token.drawingBarline) {
			boundaries.push({
				x: token.drawingBarline.x,
				tokenIndex: i,
				systemBreak: !!token.systemBreak,
				measure: counter.measure,
				startsBar: startsBar,
			})
		}
	}
	return boundaries
}

/**
 * Boundary Style:NewSystem starts a new system at that bar. Like a barline's
 * "force system break" it only acts on the top staff of the score and is
 * ignored on other staves (NWC manual: "Force new system (top staff only)"),
 * which keeps the part-only breaks of combined score+parts files out of the
 * score. It marks the barline before it on the first staff, whose barlines
 * drive line breaking (collectMeasureBoundaries). NewPage:Y is treated the
 * same, as page layout has no forced page breaks yet.
 */
function applyBoundaryBreaks(staves) {
	var top = staves.find(function(st) { return !st.hidden })
	if (!top) return
	var firstBarlines = (staves[0]?.tokens || []).filter(function(t) { return t.type === 'Barline' })
	var bar = 0
	for (var t of top.tokens) {
		if (t.type === 'Barline') bar++
		else if (t.type === 'Boundary' && t.style === 'NewSystem' && bar > 0 && firstBarlines[bar - 1]) {
			firstBarlines[bar - 1].systemBreak = true
		}
	}
}

/**
 * Collapsed staves per system (NWC Boundary Style:Collapse / EndCollapse).
 *
 * A Collapse, the first item of a bar, hides its staff from the first
 * system that starts at or after that bar, until an EndCollapse; a system
 * that contains an EndCollapse shows the staff throughout (NWC manual,
 * "Collapsing/hiding a printed staff"). Layered staves (same Y) collapse
 * only together, and a system never loses all its staves.
 *
 * Returns null when nothing collapses, else one entry per system:
 *   hidden[si]  staff si is collapsed in this system
 *   dy[si]      vertical shift that closes the gaps of collapsed staves
 *   height      system height (top line of the first staff to the bottom
 *               line of the last shown one)
 * With "Show hidden items" collapsed staves stay in place (dy 0) so they
 * can be drawn as ghosts.
 */
function computeCollapse(staves, systemBreaks, systemCount, systemHeight, opts) {
	// opts (for tests): staffY(si), fontSize, showHidden
	var staffY = opts?.staffY || getStaffY
	var fontSize = opts?.fontSize ?? getFontSize()
	var showHidden = opts?.showHidden ?? getShowHiddenItems()
	var any = false
	// Per staff: is a collapse in force at the start of each bar (by barline
	// count), and which bars contain an EndCollapse
	var states = staves.map(function(st) {
		var activeAt = [false], ends = {}, active = false, bar = 0
		for (var t of st.tokens) {
			if (t.type === 'Barline') {
				activeAt[++bar] = active
			} else if (t.type === 'Boundary' && t.style === 'Collapse') {
				active = activeAt[bar] = any = true
			} else if (t.type === 'Boundary' && t.style === 'EndCollapse') {
				active = activeAt[bar] = false
				ends[bar] = true
			}
		}
		return { activeAt: activeAt, ends: ends }
	})
	if (!any) return null

	// Distinct staff positions, top to bottom, and the staves at each
	var ys = []
	staves.forEach(function(st, si) {
		var y = staffY(si)
		if (ys.indexOf(y) < 0) ys.push(y)
	})
	ys.sort(function(a, b) { return a - b })

	var systems = []
	for (var k = 0; k < systemCount; k++) {
		var firstBar = k === 0 ? 0 : systemBreaks[k - 1].boundaryIndex + 1
		var lastBar = k < systemCount - 1 ? systemBreaks[k].boundaryIndex : Infinity
		var collapsed = states.map(function(state) {
			if (!state.activeAt[firstBar]) return false
			for (var bar in state.ends) if (+bar >= firstBar && +bar <= lastBar) return false
			return true
		})
		// A position is collapsed only if every staff drawn there is
		var groupHidden = ys.map(function(y) {
			return staves.every(function(st, si) { return staffY(si) !== y || collapsed[si] })
		})
		if (groupHidden.every(Boolean)) groupHidden = groupHidden.map(function() { return false })

		// Close the gaps: each position moves up by the space taken by the
		// collapsed positions above it
		var groupDy = [], removed = 0, lastShown = -1
		for (var g = 0; g < ys.length; g++) {
			groupDy[g] = showHidden ? 0 : 0 - removed
			if (!groupHidden[g]) lastShown = g
			else if (g < ys.length - 1) removed += ys[g + 1] - ys[g]
		}
		var height = showHidden ? systemHeight : ys[lastShown] + groupDy[lastShown] - ys[0] + fontSize
		systems.push({
			hidden: staves.map(function(st, si) { return groupHidden[ys.indexOf(staffY(si))] }),
			dy: staves.map(function(st, si) { return groupDy[ys.indexOf(staffY(si))] }),
			height: height,
		})
	}
	return systems
}

// Collapse entry of the system being drawn by the per-system loops of the
// wrap and page layouts (see computeCollapse), or null
var currentSysCollapse = null

/** Whether staff si is drawn in the current system (not collapsed). */
function staffShownInSystem(si) {
	return !currentSysCollapse || !currentSysCollapse.hidden[si]
}

/** Staff Y within the current system, after collapsed staves above close up. */
function systemStaffY(si) {
	return getStaffY(si) + (currentSysCollapse ? currentSysCollapse.dy[si] : 0)
}

/**
 * Move an element into its system's collapse layout: hide it if its staff
 * is collapsed there, re-aim bar line connections past collapsed staves,
 * and return the extra vertical shift for its staff.
 */
function applyCollapse(el, collapse, sysIdx, staves) {
	if (!collapse || el._staff == null) return 0
	var c = collapse[sysIdx]
	var si = el._staff
	if (c.hidden[si]) {
		// A mark that belongs to the system rather than its staff (a tempo
		// mark) moves onto the first staff shown in this system
		if (el._systemMark) {
			var top = c.hidden.indexOf(false)
			if (top >= 0) return c.dy[top] + getStaffY(top) - getStaffY(si)
		}
		el.hidden = true
	}
	if (el._connectTo != null && el._connectTo >= 0) {
		// Connect to the next staff shown in this system, through collapsed
		// ones that connect onwards
		var t = el._connectTo
		while (t >= 0 && c.hidden[t]) t = barConnectTarget(staves, t, true)
		el.extendBelow = t < 0 ? 0 : Math.max(0, getStaffY(t) + c.dy[t] - getFontSize() - (getStaffY(si) + c.dy[si]))
	}
	return c.dy[si]
}

/**
 * Bar numbering: a barline starts a new bar only if notes or rests came
 * since the previous one, so a leading repeat sign or a back-to-back
 * ":||:" pair doesn't count as a bar of its own.  Feed it tokens in order;
 * it returns true for barlines that start a bar, and .measure is the number
 * of the current bar.
 */
function measureCounter() {
	var sawContent = false
	var count = function(token) {
		var t = token.type
		if (t === 'Note' || t === 'Chord' || t === 'Rest' || t === 'RestChord') sawContent = true
		else if (t === 'Barline' && sawContent) {
			sawContent = false
			count.measure++
			return true
		}
		return false
	}
	count.measure = 1
	return count
}

/**
 * Center whole-measure rests in their bar, as engraving convention requires.
 * Runs after layout/reflow on final positions. A bar is centered when every
 * staff of a layer group (staves sharing a Y) has nothing but rests in it and
 * the visible content is a single lone rest; that rest moves midway between
 * its current (left-aligned) position and the closing barline, together with
 * markings attached to it (fermatas, dynamics, text at the same X).
 */
function centerMeasureRests(staves) {
	var fs = getFontSize()
	var DURATIONAL = { Note: 1, Chord: 1, Rest: 1, RestChord: 1 }

	// Per staff: bars[k] = { durs: [...], marks: [...], bar: barlineToken }
	var staffBars = staves.map(function(st) {
		var bars = [], durs = [], marks = []
		for (var tok of st.tokens || []) {
			if (DURATIONAL[tok.type]) durs.push(tok)
			else if (tok.type === 'Barline') { bars.push({ durs: durs, marks: marks, bar: tok }); durs = []; marks = [] }
			else if (tok.drawingAnnotation || tok.drawingDynamic) marks.push(tok.drawingAnnotation || tok.drawingDynamic)
		}
		return bars
	})

	var si = 0
	while (si < staves.length) {
		// Layer group: staves drawn at the same Y
		var group = [si]
		while (si + group.length < staves.length && getStaffY(si + group.length) === getStaffY(si)) group.push(si + group.length)
		si += group.length

		var barCount = Math.min.apply(null, group.map(function(g) { return staffBars[g].length }))
		for (var k = 0; k < barCount; k++) {
			// Every voice in the bar must be rests only; each voice may show at
			// most one (layered voices often repeat the same full-bar rest,
			// drawn on top of each other).
			var targets = [], ok = true
			for (var g of group) {
				var b = staffBars[g][k]
				if (b.durs.some(function(t) { return t.type !== 'Rest' })) { ok = false; break }
				var visible = b.durs.filter(function(t) { return t.drawingNoteHead && !t.drawingNoteHead.hidden })
				if (visible.length === 0) continue
				// A lone rest fills the bar whatever its written value (e.g. a half
				// rest in 2/4), so it is a full-measure rest.
				if (visible.length > 1 || b.durs.length > 1) { ok = false; break }
				targets.push({ rest: visible[0], bar: b })
			}
			if (!ok || !targets.length) continue
			var moved = []
			for (var t of targets) {
				var glyph = t.rest.drawingNoteHead
				var barGlyph = t.bar.bar.drawingBarline
				if (!barGlyph || Math.abs(glyph.y - barGlyph.y) > fs * 2) continue  // same system only
				var delta = (barGlyph.x - glyph.x - (glyph.width || 0)) / 2
				if (delta <= 0) continue
				moved.push({ origX: glyph.x, delta: delta })
				glyph.x += delta
			}
			if (!moved.length) continue
			// Move markings attached to the rest (laid out at the rest's X)
			for (var g2 of group) {
				for (var mark of staffBars[g2][k].marks) {
					var m = moved.find(function(mv) { return Math.abs(mark.x - mv.origX) < fs * 0.75 })
					if (m) mark.x += m.delta
				}
			}
		}
	}
}

/**
 * Build measure geometry from final barline positions after layout/reflow.
 * Returns a flat array of { startX, endX, topY, bottomY } — one entry per
 * measure.  Uses _systemGeometry to determine vertical bounds and the left
 * edge of the first measure in each system.
 *
 * Must be called AFTER _systemGeometry is populated and all barline drawing
 * objects have their final reflowed X/Y positions.
 */
function buildMeasureGeometry(staves) {
	if (!_systemGeometry || _systemGeometry.length === 0) return []

	const tokens = staves[0]?.tokens || []
	const fs = getFontSize()

	// Collect final barline positions and match each to a system
	const barlines = []
	for (var i = 0; i < tokens.length; i++) {
		var tok = tokens[i]
		if (tok.type !== 'Barline' || !tok.drawingBarline) continue

		var bx = tok.drawingBarline.x
		var by = tok.drawingBarline.y

		// Find the system this barline belongs to (compare Y with system bounds)
		var sysIdx = 0
		for (var si = 0; si < _systemGeometry.length; si++) {
			var sys = _systemGeometry[si]
			if (by >= sys.topY - fs * 2 && by <= sys.bottomY + fs * 2) {
				sysIdx = si
				break
			}
		}

		barlines.push({ x: bx, sysIdx: sysIdx })
	}

	if (barlines.length === 0) return []

	var measures = []
	var prevBarX = -1
	var prevSysIdx = -1

	for (var bi = 0; bi < barlines.length; bi++) {
		var bar = barlines[bi]
		var sys = _systemGeometry[bar.sysIdx]

		if (bar.sysIdx !== prevSysIdx) {
			// New system — first measure starts at the system's left stave edge
			prevBarX = sys.startX
			prevSysIdx = bar.sysIdx
		}

		measures.push({
			measureIndex: bi + 1,   // 1-based measure number
			startX: prevBarX,
			endX: bar.x,
			topY: sys.topY,
			bottomY: sys.bottomY,
		})

		prevBarX = bar.x
	}

	return measures
}

/**
 * Collect note/rest/chord X positions as anchor points for justification.
 * Returns an array of X positions (absolute, in single-line coords) sorted
 * in ascending order.  Merges across ALL staves so that anchors from any
 * staff contribute to justification.  Positions within 0.5px are deduplicated.
 */
function collectAnchors(staves) {
	var anchorSet = new Set()
	for (var si = 0; si < staves.length; si++) {
		var tokens = staves[si]?.tokens || []
		for (var i = 0; i < tokens.length; i++) {
			var token = tokens[i]
			if (token.drawingNoteHead && (token.type === 'Note' || token.type === 'Chord' || token.type === 'Rest')) {
				// Round to 0.5px to deduplicate positions that are effectively
				// the same (TickTracker aligns cross-staff, but floating-point
				// rounding can produce tiny differences).
				anchorSet.add(Math.round(token.drawingNoteHead.x * 2) / 2)
			}
		}
	}
	var anchors = Array.from(anchorSet)
	anchors.sort(function(a, b) { return a - b })
	return anchors
}

/**
 * For each staff, tracks the running clef and key signature at each barline.
 * Returns an array (per staff) of { clef, accidentals, clefForKey } representing
 * the state after all tokens up to each barline boundary.
 *
 * boundaryTokenIndices — array of token indices from stave[0] where barlines occur.
 *   We use the *count* of barlines seen (not absolute indices) since different
 *   staves may have different token indices for the same barline.
 */
function collectRunningState(staves) {
	// For each staff, walk its tokens and record the clef/key state at each barline.
	const statePerStaff = []
	for (let si = 0; si < staves.length; si++) {
		const tokens = staves[si].tokens || []
		let currentClef = 'treble'
		let currentAccidentals = []
		let currentClefForKey = 'treble'
		const stateAtBarlines = []

		for (let ti = 0; ti < tokens.length; ti++) {
			const token = tokens[ti]
			if (token.type === 'Clef') {
				currentClef = token.clef || 'treble'
				currentClefForKey = currentClef
			} else if (token.type === 'KeySignature') {
				currentAccidentals = token.accidentals || []
				if (token.clef) currentClefForKey = token.clef
			} else if (token.type === 'Barline') {
				stateAtBarlines.push({
					clef: currentClef,
					accidentals: currentAccidentals.slice(),
					clefForKey: currentClefForKey,
				})
			}
		}
		statePerStaff.push(stateAtBarlines)
	}
	return statePerStaff
}

/**
 * Creates courtesy clef and key signature drawing objects for a given staff
 * at a given position.  Returns { elements, totalWidth } where elements is
 * an array of Draw objects and totalWidth is the horizontal space consumed.
 */
function createCourtesyItems(clefStr, accidentals, clefForKey, staffY) {
	const elements = []
	// Stave-to-clef gap (matches initial system start)
	let x = getFontSize() * headerGap(CLEF_LEFT_MARGIN)

	// Courtesy clef
	const clef = clefFromString(clefStr)
	clef.moveTo(x, staffY)
	elements.push(clef)
	x += clef.width + getFontSize() * headerGap(AFTER_CLEF_GAP)

	// Courtesy key signature (only if there are accidentals)
	if (accidentals && accidentals.length > 0) {
		const keySig = new KeySignature(accidentals, clefForKey)
		keySig.moveTo(x, staffY)
		elements.push(keySig)
		x += (keySig.width || 0) + getFontSize() * headerGap(AFTER_KEYSIG_GAP)
	}

	return { elements, totalWidth: x }
}

/**
 * Given measure boundaries and an available width, decide which barlines are
 * system break points using dynamic programming to minimize total "badness"
 * across all systems (Knuth-Plass style).
 *
 * Breaks only occur at barlines.  Explicit NWC systemBreak flags act as
 * forced breaks that partition the problem into independent segments.
 *
 * Badness for a system = ((actual_width - ideal_width) / ideal_width)^2
 * This penalizes both overfull and underfull lines, with quadratic growth
 * to strongly discourage very short or very long lines.
 *
 * Returns an array of break objects: { x, boundaryIndex, systemIndex }
 */
function computeSystemBreaks(boundaries, pageWidth, leftMargin) {
	if (boundaries.length === 0) return []

	// Split boundaries into segments divided by forced breaks.
	// Each segment is solved independently via DP, then results are merged.
	const forcedBreakIndices = []
	for (let i = 0; i < boundaries.length; i++) {
		if (boundaries[i].systemBreak && i < boundaries.length - 1) {
			forcedBreakIndices.push(i)
		}
	}

	// Build segments: each segment is a range [startIdx, endIdx] of boundaries
	// that must be broken optimally within, bounded by forced breaks.
	const segments = []
	let segStart = 0
	for (const fbi of forcedBreakIndices) {
		segments.push({ start: segStart, end: fbi })
		segStart = fbi + 1
	}
	// Final segment from last forced break to end
	segments.push({ start: segStart, end: boundaries.length - 1 })

	const allBreaks = []
	let systemIndex = 0

	for (const seg of segments) {
		const segBreaks = dpOptimalBreaks(boundaries, seg.start, seg.end, pageWidth)

		for (const bi of segBreaks) {
			allBreaks.push({ x: boundaries[bi].x, boundaryIndex: bi, systemIndex })
			systemIndex++
		}

		// If this segment ended at a forced break, add that break too
		if (forcedBreakIndices.includes(seg.end)) {
			allBreaks.push({
				x: boundaries[seg.end].x,
				boundaryIndex: seg.end,
				systemIndex,
			})
			systemIndex++
		}
	}

	return allBreaks
}

/**
 * DP solver for optimal line breaks within a contiguous range of boundaries.
 *
 * Given boundaries[start..end], find the set of break indices that minimizes
 * total badness.  A "break at index i" means the system ends at boundaries[i]
 * and a new system begins after it.
 *
 * Returns an array of boundary indices where breaks should occur (NOT including
 * `end`, which is the final boundary of the segment — no break after the last
 * measure).
 */
function dpOptimalBreaks(boundaries, start, end, pageWidth) {
	const n = end - start + 1 // number of boundaries in this segment
	if (n <= 1) return []

	// measureWidths[i] = width of measure i (from previous boundary to this one)
	// For i=0, the "previous boundary" is the start of the score (x=0 or the
	// preceding forced-break X).
	const prevX = start > 0 ? boundaries[start - 1].x : 0
	const measureWidths = []
	for (let i = start; i <= end; i++) {
		const fromX = i === start ? prevX : boundaries[i - 1].x
		measureWidths.push(boundaries[i].x - fromX)
	}

	// dp[i] = minimum total badness for laying out measures 0..i
	// choice[i] = the index of the last break before i (or -1 for start of segment)
	const INF = 1e18
	const dp = new Array(n).fill(INF)
	const choice = new Array(n).fill(-1)

	for (let i = 0; i < n; i++) {
		// Try putting measures j+1..i on one system (break after j, or j=-1 for start)
		let lineWidth = 0
		for (let j = i; j >= 0; j--) {
			lineWidth += measureWidths[j]

			// If this single line is way too wide (>2x page), stop looking further back
			if (lineWidth > pageWidth * 2.5 && j < i) break

			const badness = computeBadness(lineWidth, pageWidth, i === n - 1)
			const prevCost = j > 0 ? dp[j - 1] : 0

			if (prevCost + badness < dp[i]) {
				dp[i] = prevCost + badness
				choice[i] = j > 0 ? j - 1 : -1
			}
		}
	}

	// Trace back to find break points
	const breaks = []
	let idx = choice[n - 1]
	while (idx >= 0) {
		breaks.push(start + idx)
		idx = choice[idx]
	}
	breaks.reverse()

	return breaks
}

/**
 * Compute badness (penalty) for a system line of a given width relative to
 * the target page width.
 *
 * - Underfull lines: quadratic penalty based on how much empty space remains.
 * - Overfull lines: steep penalty (we strongly avoid overflow).
 * - The last line of a segment is penalized less for being underfull (it's
 *   natural for the final system to be shorter).
 */
function computeBadness(lineWidth, pageWidth, isLastLine) {
	const ratio = lineWidth / pageWidth

	if (ratio > 1.0) {
		// Overfull — steep penalty to avoid overflow
		return (ratio - 1.0) * (ratio - 1.0) * 100
	}

	// Underfull — quadratic penalty on the shortfall
	const shortfall = 1.0 - ratio
	if (isLastLine) {
		// Last line is allowed to be slightly shorter, but orphan lines
		// (very short last systems) should still be strongly discouraged.
		return shortfall * shortfall * 5
	}
	return shortfall * shortfall * 10
}

/**
 * Two-pass line breaking refinement.
 *
 * After the first DP pass, checks how well each system fills its target width.
 * If any non-last system fills less than REFLOW_THRESHOLD (75%), the measure
 * widths are scaled down (using the median fill ratio) and the DP is re-run.
 * This produces line breaks that match the effective post-justification widths,
 * eliminating large gaps when rod/spring balance compresses spacing.
 *
 * @param {Array} boundaries - Original measure boundary array
 * @param {Array} firstBreaks - Break positions from pass 1
 * @param {number} pageWidth - Target content width
 * @param {number} leftMargin - Left margin width
 * @param {number} singleLineWidth - Total single-line layout width
 * @returns {Array} Possibly improved break positions
 */
const REFLOW_THRESHOLD = 0.75

function reflowIfSparse(boundaries, firstBreaks, pageWidth, leftMargin, singleLineWidth, staves) {
	if (firstBreaks.length === 0) return firstBreaks

	var breakXs = firstBreaks.map(b => b.x)
	var systemCount = breakXs.length + 1

	// Compute fill ratios for non-last systems
	var ratios = []
	for (let sysIdx = 0; sysIdx < systemCount - 1; sysIdx++) {
		var sysStartX = sysIdx === 0 ? 0 : breakXs[sysIdx - 1]
		var sysEndX = breakXs[sysIdx]
		var naturalWidth = sysEndX - sysStartX
		if (pageWidth > 0) ratios.push(naturalWidth / pageWidth)
	}

	if (ratios.length === 0) return firstBreaks

	var worstRatio = Math.min(...ratios)

	// Only reflow if fill is clearly insufficient
	if (worstRatio >= REFLOW_THRESHOLD) return firstBreaks

	// Use median ratio as scale factor — more stable than worst or mean
	var sorted = [...ratios].sort((a, b) => a - b)
	var medianRatio = sorted[Math.floor(sorted.length / 2)]
	var scale = Math.max(0.3, Math.min(medianRatio, 0.95))

	// Scale boundary X positions and re-run DP.
	// The DP sees narrower measures → packs more per line.
	var scaledBoundaries = boundaries.map(b => ({
		...b,
		x: b.x * scale,
	}))

	var newBreaks = computeSystemBreaks(scaledBoundaries, pageWidth, leftMargin)

	// Map break X positions back to original (unscaled) coordinates.
	// The boundaryIndex is still valid since both arrays have the same length.
	var reflowed = newBreaks.map(brk => ({
		...brk,
		x: boundaries[brk.boundaryIndex].x,
	}))

	// The packed systems are compressed to the page by their springs, which
	// stop at the notes' rigid widths: where a system can't get down to the
	// page width (bars of tuplets under a melody have little give), the
	// first breaks stand, so a bar isn't drawn past the page's edge.
	if (staves && !systemsCompress(staves, reflowed, pageWidth, singleLineWidth)) return firstBreaks
	return reflowed
}

/**
 * Whether every justified system of `breaks` fits in pageWidth under the
 * spring-rod model (buildSpringMap); the last system isn't justified, and
 * the uniform model always scales to the width.
 */
function systemsCompress(staves, breaks, pageWidth, singleLineWidth) {
	if (getSpacingModel() !== 'spring') return true
	var xs = breaks.map(b => b.x)
	for (var k = 0; k < xs.length; k++) {
		var start = k === 0 ? 0 : xs[k - 1], end = xs[k]
		var map = buildSpringMap(staves, start, end, pageWidth)
		if (!map) continue
		var width = (end - start) + map.anchorOffsets[map.anchorOffsets.length - 1]
		if (width > pageWidth * 1.02) return false
	}
	return true
}

// Maximum stretch factor per gap between adjacent anchors (note positions).
// Keeps note spacing from becoming unnaturally wide.
const MAX_INTRA_STRETCH = 5.0

// ---------------------------------------------------------------------------
// Spring-Rod Spacing Model
// ---------------------------------------------------------------------------
// Ross/Gould duration-to-space ratios (quarter note = 1.0).
// Based on Ted Ross "Teach Yourself the Art of Music Engraving" and
// Elaine Gould "Behind Bars" — the standard professional engraving tables.
// Doubling duration adds ~40%, not 100% (logarithmic, not linear).
const ROSS_RATIOS = [
	[1/64, 0.35], [1/32, 0.45], [1/16, 0.55], [1/8, 0.70],
	[1/4, 1.00],  [3/8, 1.15],  [1/2, 1.40],  [3/4, 1.60],
	[1/1, 1.90],  [2/1, 2.20],
]

/**
 * Look up the Ross/Gould spring width for a given duration value.
 * Returns the ideal spring length in pixels (at current font size).
 * Quarter note = 0.75 * fontSize; other durations scale per Ross table.
 */
function rossSpringWidth(durValue) {
	var val = durValue ? durValue.value() : 0.25
	var ratio = ROSS_RATIOS[ROSS_RATIOS.length - 1][1] // default to longest
	for (var i = 0; i < ROSS_RATIOS.length; i++) {
		if (val <= ROSS_RATIOS[i][0]) {
			ratio = ROSS_RATIOS[i][1]
			break
		}
	}
	// Duration proportionality: interpolate between uniform (ratio=1) and
	// the Ross/Gould ratio.  At 0 all notes get same spring; at 1 standard
	// engraving; above 1 duration differences are exaggerated.
	var prop = getDurationProportionality()
	var effectiveRatio = 1.0 + (ratio - 1.0) * prop
	// Base unit: a quarter-note spring = springDensity * fontSize.
	return effectiveRatio * getFontSize() * getSpringDensity()
}

// Minimum spring factor — prevents notes from overlapping.
const SPRING_FACTOR_MIN = 0.2
// Maximum spring factor — prevents excessive stretching.
const SPRING_FACTOR_MAX = 5.0

/**
 * Build a spring justification map for one system.
 *
 * For each note/rest anchor in the system, we know:
 * - _rod: the rigid physical width of the note unit (notehead + accidental + dots + flag)
 * - _spring: the ideal elastic gap after the note (Ross/Gould table)
 *
 * We compute a single spring factor for the entire system that compresses
 * or stretches all springs uniformly to fill the target width.
 *
 * Returns { anchors, anchorOffsets, factor } or null if insufficient data.
 */
function buildSpringMap(staves, systemStartX, systemEndX, targetWidth) {
	// Collect rod/spring data from ALL staves.  For each anchor position
	// (beat), take the max rod across staves — the widest note unit at
	// that beat determines the minimum space.  Spring uses max too so
	// the longest duration at a beat drives the gap.
	var entryMap = {}  // key: rounded anchorX → { anchorX, rod, spring }
	for (var si = 0; si < staves.length; si++) {
		var tokens = staves[si]?.tokens || []
		for (var i = 0; i < tokens.length; i++) {
			var token = tokens[i]
			if (!token.drawingNoteHead) continue
			if (token.type !== 'Note' && token.type !== 'Chord' && token.type !== 'Rest') continue
			var ax = token.drawingNoteHead.x
			if (ax < systemStartX || ax > systemEndX) continue
			// Round to 0.5px to group cross-staff positions at the same beat
			var key = Math.round((ax - systemStartX) * 2) / 2
			var rod = token._rod || 0
			var spring = token._spring || getFontSize() * 0.75
			var existing = entryMap[key]
			if (!existing) {
				entryMap[key] = { anchorX: key, rod: rod, spring: spring }
			} else {
				// Take max rod and max spring across staves at the same beat
				existing.rod = Math.max(existing.rod, rod)
				existing.spring = Math.max(existing.spring, spring)
			}
		}
	}

	// Convert to sorted array
	var entries = Object.values(entryMap)
	entries.sort(function(a, b) { return a.anchorX - b.anchorX })
	if (entries.length < 2) return null

	var totalRods = 0
	var totalSprings = 0
	for (var i = 0; i < entries.length; i++) {
		totalRods += entries[i].rod
		totalSprings += entries[i].spring
	}

	// Natural width of this system's content (from the single-line layout)
	var naturalWidth = systemEndX - systemStartX

	// How much do springs need to grow (or shrink) to reach the target?
	// factor = 1.0 means springs stay at natural size.
	// factor > 1.0 means springs stretch (system was narrower than target).
	// factor < 1.0 means springs compress (system was wider than target).
	// We solve: naturalWidth + totalSprings * (factor - 1) = targetWidth
	//   => factor = 1 + (targetWidth - naturalWidth) / totalSprings
	var factor = totalSprings > 0
		? Math.max(SPRING_FACTOR_MIN, Math.min(SPRING_FACTOR_MAX,
			1.0 + (targetWidth - naturalWidth) / totalSprings))
		: 1.0

	// Build cumulative anchor offsets.
	// For each gap between consecutive anchors:
	//   naturalGap = distance in single-line layout
	//   springPortion = the spring of the left anchor's note (clamped to gap)
	//   rodPortion = naturalGap - springPortion (the non-spring part of the gap)
	//   newGap = rodPortion + springPortion * factor
	//   offset delta = newGap - naturalGap = springPortion * (factor - 1)
	//
	// First pass: compute effective total springs (after clamping to gap size).
	// This is needed because the factor formula assumes all spring length is
	// usable, but springs wider than their gap get clamped.
	// rodSpringBalance scales the spring portion: 0 = all rigid, 1 = natural, 2 = extra elastic.
	var balance = getRodSpringBalance()
	var effectiveSprings = 0
	for (var i = 1; i < entries.length; i++) {
		var naturalGap = entries[i].anchorX - entries[i - 1].anchorX
		var sp = entries[i - 1].spring * balance
		if (sp > naturalGap) sp = naturalGap
		effectiveSprings += sp
	}
	// Include trailing gap's spring
	var lastEntry = entries[entries.length - 1]
	var trailingNatural = naturalWidth - lastEntry.anchorX
	if (trailingNatural > 0) {
		var trailSp = lastEntry.spring * balance
		if (trailSp > trailingNatural) trailSp = trailingNatural
		effectiveSprings += trailSp
	}

	// Recompute factor using effective springs
	var factor = effectiveSprings > 0
		? Math.max(SPRING_FACTOR_MIN, Math.min(SPRING_FACTOR_MAX,
			1.0 + (targetWidth - naturalWidth) / effectiveSprings))
		: 1.0

	// When compressing, a gap may not shrink below the rod (rigid width,
	// including lyric text) of the note before it; only the excess is
	// elastic. Recompute the factor with those limits so the system still
	// fills the target width.
	var compressing = factor < 1
	var springOf = function(i) {
		var naturalGap = entries[i].anchorX - entries[i - 1].anchorX
		var sp = Math.min(entries[i - 1].spring * balance, naturalGap)
		if (compressing) sp = Math.min(sp, Math.max(0, naturalGap - entries[i - 1].rod))
		return sp
	}
	if (compressing) {
		var limitedSprings = trailingNatural > 0 ? Math.min(lastEntry.spring * balance, trailingNatural) : 0
		for (var i = 1; i < entries.length; i++) limitedSprings += springOf(i)
		if (limitedSprings > 0) {
			factor = Math.max(SPRING_FACTOR_MIN, Math.min(1, 1.0 + (targetWidth - naturalWidth) / limitedSprings))
		}
	}

	var anchors = []
	var anchorOffsets = [0]
	anchors.push(entries[0].anchorX)
	var cumOffset = 0
	for (var i = 1; i < entries.length; i++) {
		anchors.push(entries[i].anchorX)
		var naturalGap = entries[i].anchorX - entries[i - 1].anchorX
		var springPortion = springOf(i)
		var rodPortion = naturalGap - springPortion
		var newGap = rodPortion + springPortion * factor
		cumOffset += (newGap - naturalGap)
		anchorOffsets.push(cumOffset)
	}

	// Add a virtual end anchor at the system boundary so that the last
	// note's spring is also stretched, pushing the trailing barline to
	// the right edge of the system.
	if (trailingNatural > 0) {
		var trailingSpring = lastEntry.spring * balance
		if (trailingSpring > trailingNatural) trailingSpring = trailingNatural
		var trailingRod = trailingNatural - trailingSpring
		var trailingNew = trailingRod + trailingSpring * factor
		var endOffset = cumOffset + (trailingNew - trailingNatural)
		anchors.push(naturalWidth)
		anchorOffsets.push(endOffset)
	}

	return { anchors, anchorOffsets, factor }
}

/**
 * Compute the spring-justified X position for an element.
 * Uses the same piecewise-constant snap as computeJustifyX — elements
 * near an anchor get that anchor's offset, keeping note units rigid.
 */
function springJustifyX(relX, springMap) {
	if (!springMap) return relX
	var { anchors, anchorOffsets } = springMap
	if (!anchors || anchors.length < 2) return relX

	// Before first anchor
	if (relX <= anchors[0]) {
		return relX + anchorOffsets[0]
	}
	// After last anchor
	if (relX >= anchors[anchors.length - 1]) {
		return relX + anchorOffsets[anchors.length - 1]
	}

	// Find bracket and snap to nearest anchor's offset
	var lo = 0
	for (var i = 0; i < anchors.length - 1; i++) {
		if (relX >= anchors[i] && relX < anchors[i + 1]) {
			lo = i
			break
		}
	}
	var mid = (anchors[lo] + anchors[lo + 1]) / 2
	var offset = relX < mid ? anchorOffsets[lo] : anchorOffsets[lo + 1]
	return relX + offset
}

/**
 * Build a justification map for one system using anchor points.
 *
 * Anchors are note/rest X positions within the system — the natural spacing
 * points.  Extra space is distributed at anchor gaps (between consecutive
 * notes) so that elements belonging to the same note unit (head, stem,
 * dot, accidental, beam endpoint) all receive the same offset and stay
 * together.
 *
 * relBarXs — barline positions relative to system start
 * extraSpace — total extra px to distribute
 * anchors — sorted array of note/rest X positions relative to system start
 *
 * Returns { anchors, anchorOffsets, relBarXs, barlineOffsets }
 */
function buildBarlineMap(relBarXs, extraSpace, anchors) {
	// Degenerate cases
	if (extraSpace <= 0 || (anchors || []).length < 2) {
		return {
			anchors: anchors || [],
			anchorOffsets: (anchors || []).map(() => 0),
			relBarXs,
			barlineOffsets: relBarXs.map(() => 0),
		}
	}

	// Phase 1: compute per-gap ideal extra, capped at MAX_INTRA_STRETCH.
	// A "gap" is the space between two consecutive anchors.
	// Rod-spring balance scales the stretch cap: 0 = no stretch (all rigid),
	// 1.0 = default (5x cap), 2.0 = very elastic (9x cap).
	var balance = getRodSpringBalance()
	var effectiveMaxStretch = 1.0 + (MAX_INTRA_STRETCH - 1.0) * balance
	var gaps = []
	for (var i = 1; i < anchors.length; i++) {
		gaps.push(anchors[i] - anchors[i - 1])
	}
	var totalGapWidth = gaps.reduce((s, g) => s + g, 0) || 1

	var usedByStretch = 0
	var gapExtras = []
	for (var i = 0; i < gaps.length; i++) {
		var gap = gaps[i]
		if (gap <= 0) {
			gapExtras.push(0)
			continue
		}
		var idealExtra = extraSpace * (gap / totalGapWidth)
		var maxExtra = gap * (effectiveMaxStretch - 1.0)
		var actual = Math.min(idealExtra, maxExtra)
		gapExtras.push(actual)
		usedByStretch += actual
	}

	// Phase 2: remaining space goes to barline padding.
	var remainingSpace = extraSpace - usedByStretch
	var totalBarSpan = relBarXs.length > 0 ? (relBarXs[relBarXs.length - 1] || 1) : 1
	var barlineOffsets = relBarXs.map(function(bx) {
		return remainingSpace * (bx / totalBarSpan)
	})

	// Build cumulative anchor offsets (how much each anchor shifts right).
	// Anchor 0 gets offset 0 (it's the system start reference).
	// Anchor i gets the sum of gapExtras[0..i-1].
	var anchorOffsets = [0]
	var cumExtra = 0
	for (var i = 0; i < gapExtras.length; i++) {
		cumExtra += gapExtras[i]
		anchorOffsets.push(cumExtra)
	}

	return { anchors, anchorOffsets, relBarXs, barlineOffsets }
}

/**
 * Compute the justified X position for an element at original relX
 * within a system, given the barline map from buildBarlineMap.
 *
 * Uses piecewise-constant offsets: each element snaps to the offset of
 * its nearest anchor.  This keeps note units (head, stem, dot, beam
 * endpoint, accidental) rigid — they all share the same anchor and
 * therefore the same offset.  The jump between offsets happens at the
 * midpoint between consecutive anchors, so barlines and other
 * inter-note elements land on a reasonable offset too.
 *
 * Returns the new X position (relative to system left edge).
 */
function computeJustifyX(relX, barlineMap) {
	var { anchors, anchorOffsets, relBarXs, barlineOffsets } = barlineMap

	if (!anchors || anchors.length < 2) {
		// No anchors — fall back to barline-only padding
		if (relBarXs && relBarXs.length > 0) {
			var bIdx = -1
			for (var i = 0; i < relBarXs.length; i++) {
				if (relX >= relBarXs[i]) bIdx = i
				else break
			}
			return relX + (bIdx >= 0 ? barlineOffsets[bIdx] : 0)
		}
		return relX
	}

	// Elements before the first anchor get anchor 0's offset.
	if (relX <= anchors[0]) {
		return relX + anchorOffsets[0] + barlinePadAt(relX, relBarXs, barlineOffsets)
	}
	// Elements after the last anchor get the last anchor's offset.
	if (relX >= anchors[anchors.length - 1]) {
		return relX + anchorOffsets[anchors.length - 1] + barlinePadAt(relX, relBarXs, barlineOffsets)
	}

	// Find the bracket: the two anchors surrounding relX.
	var lo = 0
	for (var i = 0; i < anchors.length - 1; i++) {
		if (relX >= anchors[i] && relX < anchors[i + 1]) {
			lo = i
			break
		}
	}

	// Snap to nearest anchor's offset (piecewise-constant).
	// The jump between offsets[lo] and offsets[lo+1] occurs at the
	// midpoint of the gap, so note-unit elements clustered near their
	// anchor all receive the same offset.
	var gapStart = anchors[lo]
	var gapEnd = anchors[lo + 1]
	var mid = (gapStart + gapEnd) / 2
	var offset = relX < mid ? anchorOffsets[lo] : anchorOffsets[lo + 1]

	return relX + offset + barlinePadAt(relX, relBarXs, barlineOffsets)
}

/**
 * Get the cumulative barline padding at a given relX.
 */
function barlinePadAt(relX, relBarXs, barlineOffsets) {
	if (!relBarXs || relBarXs.length === 0) return 0
	var bIdx = -1
	for (var i = 0; i < relBarXs.length; i++) {
		if (relX >= relBarXs[i]) bIdx = i
		else break
	}
	return bIdx >= 0 ? barlineOffsets[bIdx] : 0
}

/* Rerenders all drawing objects */
function quickDraw(dataOrContext, x, y) {
	const ctx = dataOrContext?.getContext ? dataOrContext.getContext() : window.ctx
	const canvas = dataOrContext?.getCanvas ? dataOrContext.getCanvas() : window.canvas
	
	if (!ctx || !canvas) {
		console.warn('quickDraw called without valid context')
		return
	}
	
	// Fill with opaque background rather than clearRect (which leaves transparent
	// pixels that the ink bleed shader misinterprets as solid ink).
	// In page mode, use a gray background for the areas between pages; the
	// shader detects this gray and skips ink processing there.
	ctx.save()
	ctx.setTransform(1, 0, 0, 1, 0, 0)  // reset to device pixels for full-canvas fill
	ctx.fillStyle = _pageGeometry ? '#c8c8c8' : '#ffffff'
	ctx.fillRect(0, 0, canvas.width, canvas.height)
	ctx.restore()

	ctx.save()
	// Translate by screen-space scroll offset, then scale into score-space.
	// The transform chain is: DPR (from resize) → scroll translate → zoom scale.
	ctx.translate(x || 0, y || 0)
	var zoom = getZoomLevel()
	if (zoom !== 1) ctx.scale(zoom, zoom)
	// Draw page backgrounds (in page mode) before the score elements
	if (_pageGeometry) {
		_drawPageBackgrounds(ctx, _pageGeometry)
	}
	drawing.draw(ctx)
	// Draw playback highlights on top of the score (cursor + active notes).
	// The highlighter is set externally via setPlaybackHighlighter().
	if (_playbackHighlighter) {
		_playbackHighlighter.drawHighlights(ctx, _systemGeometry, _measureGeometry)
	}
	ctx.restore()

	// Post-processing: ink bleed / print emulation
	// Pass scroll offset (scaled to device pixels) and zoom so the paper
	// texture pins to score coordinates.
	if (_inkBleedRenderer && _inkBleedRenderer.enabled) {
		var dpr = canvas.width / (parseFloat(canvas.style.width) || canvas.width)
		var scrollX = -(x || 0) * dpr  // x is -scrollLeft; negate and scale to device px
		var scrollY = -(y || 0) * dpr
		_inkBleedRenderer.render(scrollX, scrollY, getZoomLevel(), !!_pageGeometry)
	}
}

window.quickDraw = quickDraw

// Ink bleed renderer — set externally via setInkBleedRenderer().
var _inkBleedRenderer = null

function setInkBleedRenderer(renderer) {
	_inkBleedRenderer = renderer
}

// Playback highlighter reference — set by main.js to allow quickDraw to
// paint highlights after the score without a circular import.
let _playbackHighlighter = null

// Page layout geometry — set by scorePageLayout(), read by quickDraw()
// to draw page backgrounds before the score elements.
let _pageGeometry = null

// System geometry — set by all layout modes, read by quickDraw() to pass
// to the playback highlighter for full-system cursor spanning.
// Array of { topY, bottomY, startX, endX } per system in absolute canvas coordinates.
let _systemGeometry = null

// Measure geometry — set by all layout modes after _systemGeometry is built.
// Flat array of { startX, endX, topY, bottomY } per measure, for bar highlighting.
let _measureGeometry = null

/** Register the playback highlighter so quickDraw can call drawHighlights(). */
function setPlaybackHighlighter(highlighter) {
	_playbackHighlighter = highlighter
}

/**
 * Draw lyric continuation dashes between syllables of the same word.
 * Scans each stave's tokens for notes whose lyric text ends in '-' and
 * draws a centered dash between that note and the next lyric-bearing note.
 */
function layoutLyricDashes(drawing, staves) {
	var fs = getFontSize()
	var lyricFontSize = Math.round(fs * 0.38)

	for (var si = 0; si < staves.length; si++) {
		drawing.markHidden = !!staves[si].hidden // ghost dashes of a shown hidden staff
		drawing.currentStaff = si
		var tokens = staves[si].tokens
		if (!tokens) continue

		var verseOf = function(t, v) { return (t.texts || (t.text ? [t.text] : []))[v] || '' }
		for (var i = 0; i < tokens.length; i++) {
			var token = tokens[i]
			if (!token.drawingNoteHead) continue
			var verses = token.texts || (token.text ? [token.text] : [])
			for (var vi = 0; vi < verses.length; vi++) {
				// Only syllables that continue a word into a later note
				if (!verses[vi] || !verses[vi].endsWith('-')) continue

				// The word continues at the next note carrying a syllable in this
				// verse; notes in between (slurred/tied) carry no text.
				var nextHead = null
				for (var j = i + 1; j < tokens.length; j++) {
					var nt = tokens[j]
					if (nt.type === 'Barline' || !nt.drawingNoteHead) continue
					if (verseOf(nt, vi)) { nextHead = nt.drawingNoteHead; break }
				}
				if (!nextHead) continue

				var startX = token.drawingNoteHead.x + ((token._verseWidths && token._verseWidths[vi]) || token.drawingNoteHead.width || 0)
				var endX = nextHead.x
				if (endX <= startX) continue

				// One dash centered in the gap; long gaps get a dash every ~3 spaces
				var gapW = endX - startX
				var count = Math.max(1, Math.floor(gapW / (fs * 3)))
				for (var di = 0; di < count; di++) {
					var dash = new Text('-', 0, {
						font: lyricFontSize + 'px ' + getMusicTextFamily(),
						textAlign: 'center',
					})
					dash.moveTo(startX + gapW * (di + 0.5) / count, getStaffY(si))
					dash.offsetY = lyricVerseOffsetY(staves, si, vi)
					drawing.add(dash)
				}
			}
		}
	}
	drawing.markHidden = false
	drawing.currentStaff = null
}

/**
 * Draw triplet/tuplet brackets and numerals above groups of triplet notes.
 * Scans each stave's tokens for notes with triplet=1 (start) through
 * triplet=3 (end) and draws a bracket or numeral spanning the group.
 *
 * Engraving rules:
 * - Numeral "3" goes on the beam/stem side of the notes (not the notehead side).
 * - Fully beamed triplets: just the numeral, no bracket (the beam groups them).
 * - Unbeamed/mixed triplets (quarters, rests): bracket + numeral.
 * - Vocal staves with lyrics: numeral above to stay clear of lyrics.
 */
function layoutTripletBrackets(drawing, staves) {
	var fs = getFontSize()

	for (var si = 0; si < staves.length; si++) {
		drawing.markHidden = !!staves[si].hidden // ghosts of a shown hidden staff
		drawing.currentStaff = si
		var tokens = staves[si].tokens
		if (!tokens) continue

		// Check if this stave has lyrics (vocal music)
		var hasLyrics = staves[si].lyrics && staves[si].lyrics.length > 0
			&& staves[si].lyrics.some(function(l) { return l && l.length > 0 })

		var i = 0
		while (i < tokens.length) {
			var token = tokens[i]
			// Look for triplet start (triplet=1)
			if ((token.type === 'Note' || token.type === 'Chord' || token.type === 'Rest') &&
				token.triplet === 1) {

				// Collect all tokens in this tuplet group, up to its end or
				// the bar's (a MusicXML 36-tuplet runs past 20 tokens)
				var groupTokens = [token]
				var maxScan = tokens.length
				for (var j = i + 1; j < maxScan; j++) {
					var nt = tokens[j]
					if (nt.type === 'Barline') break
					if ((nt.type === 'Note' || nt.type === 'Chord' || nt.type === 'Rest') &&
						nt.triplet) {
						groupTokens.push(nt)
						if (nt.triplet === 3) break
					}
				}

				// Find start/end noteheads for positioning
				var startHead = null, endHead = null
				for (var gi = 0; gi < groupTokens.length; gi++) {
					if (groupTokens[gi].drawingNoteHead) {
						if (!startHead) startHead = groupTokens[gi].drawingNoteHead
						endHead = groupTokens[gi].drawingNoteHead
					}
				}

				// A MusicXML tuplet whose number the engraver hid (show-number none)
				if (token.tupletShow === false) startHead = endHead = null

				if (startHead && endHead) {
					var startX = startHead.x
					var endX = endHead.x + (endHead.width || 0)
					var spanW = endX - startX
					if (spanW > 0) {
						// Determine stem direction (check majority of notes in group)
						var upCount = 0, downCount = 0
						for (var gi = 0; gi < groupTokens.length; gi++) {
							var gt = groupTokens[gi]
							if (gt.type === 'Rest') continue
							if (gt.Stem === 'Up' || gt.stem === 1) upCount++
							else if (gt.Stem === 'Down' || gt.stem === 2) downCount++
							else if ((gt.position || 0) < 0) upCount++
							else downCount++
						}
						var stemUp = upCount >= downCount

						// Check if ALL notes in the group are beamed together.
						// Fully-beamed triplets get just the numeral; others get bracket + numeral.
						var allBeamed = groupTokens.length >= 2
						for (var gi = 0; gi < groupTokens.length; gi++) {
							var gt = groupTokens[gi]
							if (gt.type === 'Rest') { allBeamed = false; break }
							if (gt.duration < 8) { allBeamed = false; break }   // quarter or longer
							if (!gt.beam) { allBeamed = false; break }          // no beam marker
						}

						// Placement: numeral goes on the STEM side (beam side).
						// Exception: vocal staves with lyrics → always above to avoid lyrics.
						var above
						if (hasLyrics) {
							above = true  // vocal music: above to clear lyrics
						} else {
							above = stemUp  // stem side: stems up → above, stems down → below
						}

						// Compute bracket position from actual note extremes,
						// not a fixed staff position.  This ensures clearance
						// when notes sit above or below the staff.
						var maxRelPos = 0, minRelPos = 8
						for (var gi = 0; gi < groupTokens.length; gi++) {
							var gt = groupTokens[gi]
							if (gt.type === 'Rest') continue
							var pos = (gt.position || 0) + 4
							if (gt.type === 'Chord' && gt.notes) {
								for (var ci = 0; ci < gt.notes.length; ci++) {
									var cp = (gt.notes[ci].position || 0) + 4
									if (cp > maxRelPos) maxRelPos = cp
									if (cp < minRelPos) minRelPos = cp
								}
							}
							if (pos > maxRelPos) maxRelPos = pos
							if (pos < minRelPos) minRelPos = pos
						}

						// Stem extent (~3.5 staff spaces = 7 half-spaces)
						// Beamed groups: numeral sits close to the beam (~0.5sp = 1 half-space pad).
						// Unbeamed groups: bracket clears the notehead + bracket hook (~1sp = 2 half-space pad).
						var stemExtent = 7
						var bracketPad = allBeamed ? 1 : 2
						var bracketPos
						if (above) {
							bracketPos = maxRelPos + stemExtent + bracketPad
							if (bracketPos < 12) bracketPos = 12  // never closer than 1 space above top line
						} else {
							bracketPos = minRelPos - stemExtent - bracketPad
							if (bracketPos > -4) bracketPos = -4  // never closer than 0 below bottom line
						}
						var below = !above
						// The tuplet's number (tupletNum, from a MusicXML
						// time-modification); NWC tokens are triplets
						var bracket = new TupletBracket(String(token.tupletNum || 3), spanW, below, allBeamed)
						bracket.moveTo(startX, getStaffY(si))
						bracket.positionY(bracketPos)
						drawing.add(bracket)
					}
				}
			}
			i++
		}
	}
	drawing.markHidden = false
	drawing.currentStaff = null
}

/**
 * Split ties/slurs that cross system breaks into two partial arcs.
 * Called AFTER the reflow pass has repositioned all elements.
 *
 * Detection: after reflow, a cross-system tie will have its start and end
 * on different system Y positions.  The endY will be offset by at least
 * one system height from the startY.
 *
 * systemHeight — the vertical distance of one system (top staff to bottom + gap)
 * leftEdgeX — the X coordinate of the system left edge (for leading arcs)
 * rightEdgeXs — per-system right edge X (for trailing arcs), array indexed by system
 * systemYOffsets — per-system Y offset (for mapping Y back to system index)
 */
function splitCrossSystemTies(drawing, systemHeight, interSystemGap) {
	if (systemHeight <= 0) return

	var toRemove = []
	var toAdd = []
	var fs = getFontSize()
	var arcWidth = fs * 2  // width of the partial arc

	for (var el of drawing.set) {
		// Identify Tie/Slur objects: they have endx, endy, and width properties
		if (el.endx == null || el.endy == null || el.width == null) continue
		// Skip PartialTie objects (they don't have the same structure)
		if (el instanceof PartialTie) continue

		// Detect cross-system ties/slurs.
		// Primary: use stored system index from reflow pass.
		// Fallback: Y-distance heuristic for elements without _sysIdx.
		var isCrossSystem = false
		if (el._endYShift != null) {
			// Reflow recorded that the end point lies in a later system
			isCrossSystem = el._endYShift !== 0
		} else if (el._sysIdx != null) {
			var yDiff = Math.abs(el.endy - el.y)
			isCrossSystem = yDiff > systemHeight * 0.5
		} else {
			var yDiff = Math.abs(el.endy - el.y)
			isCrossSystem = yDiff > systemHeight * 0.8
		}

		if (!isCrossSystem) continue

		// This tie/slur crosses a system break.  Replace with two partial arcs.
		toRemove.push(el)
		var tieDir = el.direction || 1

		// Trailing arc: from the start note, curving to the right
		var trailing = new PartialTie(
			{ x: el.x, y: el.y, width: 0, offsetY: 0 },
			arcWidth, 'trailing', tieDir
		)
		// Override position — the synthetic glyph produces offset anchoring;
		// we want the exact position already computed for this tie/slur.
		trailing.x = el.x
		trailing.y = el.y

		// Leading arc: curving in from the left to the end note
		var leading = new PartialTie(
			{ x: el.endx, y: el.endy, width: 0, offsetY: 0 },
			arcWidth, 'leading', tieDir
		)
		leading.x = el.endx - arcWidth
		leading.y = el.endy

		toAdd.push(trailing)
		toAdd.push(leading)
	}

	for (var i = 0; i < toRemove.length; i++) drawing.remove(toRemove[i])
	for (var i = 0; i < toAdd.length; i++) drawing.add(toAdd[i])
}

/**
 * Adjust hairpin wedge widths to span from the DynamicVariance token to the next
 * dynamic-related token or the next barline.
 */
function layoutHairpinSpans(drawing, staves) {
	for (var si = 0; si < staves.length; si++) {
		var tokens = staves[si].tokens
		if (!tokens) continue

		for (var i = 0; i < tokens.length; i++) {
			var token = tokens[i]
			if (token.type !== 'DynamicVariance' || !token.drawingHairpin) continue

			var hp = token.drawingHairpin
			var startX = hp.x
			var fs = getFontSize()
			var gap = fs * 0.3  // horizontal gap between hairpin and adjacent markings

			// Find the end point: next Dynamic, DynamicVariance, or Barline
			var endX = startX + fs * 3  // default fallback
			for (var j = i + 1; j < tokens.length; j++) {
				var nt = tokens[j]
				if (nt.type === 'Dynamic' || nt.type === 'DynamicVariance') {
					if (nt.drawingHairpin) {
						// Next item is another hairpin — end just before it
						endX = nt.drawingHairpin.x - gap
					} else if (nt.drawingDynamic) {
						// Next item is a text dynamic (p, f, etc.) — end just before it
						endX = nt.drawingDynamic.x - gap
					} else {
						endX = startX + fs * 3
					}
					break
				}
				if (nt.type === 'Barline' && nt.drawingBarline) {
					endX = nt.drawingBarline.x - gap
					break
				}
				// Track the last note/chord position as a running fallback
				if ((nt.type === 'Note' || nt.type === 'Chord') && nt.drawingNoteHead) {
					endX = nt.drawingNoteHead.x + (nt.drawingNoteHead.width || 0)
				}
			}

			var newWidth = Math.max(endX - startX, fs * 1.5)
			hp.spanWidth = newWidth
			hp.width = newWidth
		}
	}
}

/**
 * Flow marks written right after a barline belong to it: closing marks
 * (Fine, D.C., D.S., To Coda) are right-aligned to end at that barline, and
 * Segno/Coda signs start the following bar. Laid out at the cursor after the
 * barline they would hang past the end of a system at a line break (or be
 * reflowed onto the wrong system). Runs on the single-line layout.
 */
function anchorFlowMarks(staves) {
	var fs = getFontSize()
	var DURATIONAL = { Note: 1, Chord: 1, Rest: 1, RestChord: 1 }
	for (var stave of staves) {
		var tokens = stave.tokens || []
		for (var i = 0; i < tokens.length; i++) {
			var t = tokens[i]
			if (t.type !== 'Flow' || !t.drawingAnnotation) continue
			// Nearest barline on each side with no note/rest in between
			var before = -1, after = -1
			for (var b = i - 1; b >= 0 && !DURATIONAL[tokens[b].type]; b--) if (tokens[b].type === 'Barline') { before = b; break }
			for (var a = i + 1; a < tokens.length && !DURATIONAL[tokens[a].type]; a++) if (tokens[a].type === 'Barline') { after = a; break }
			var el = t.drawingAnnotation
			if (el instanceof Text) {
				// Closing mark: end at the barline it precedes (or follows)
				var bar = after >= 0 ? tokens[after].drawingBarline : before >= 0 ? tokens[before].drawingBarline : null
				if (!bar) continue
				el.textAlign = 'right'
				el.x = bar.x - fs * 0.1
			} else if (before >= 0 || after >= 0) {
				// Sign: onto the first note/rest of the bar that starts here
				for (var j = Math.max(i, after) + 1; j < tokens.length; j++) {
					if (DURATIONAL[tokens[j].type] && tokens[j].drawingNoteHead) { el.x = tokens[j].drawingNoteHead.x; break }
				}
			}
		}
	}
}

/**
 * Hairpins from note attributes: NWC's Crescendo/Diminuendo commands flag
 * the selected notes, and the wedge spans each run of consecutive flagged
 * notes (across barlines), at the height of the most recent dynamic or
 * variance on the staff. The wedge is stored on the run's first note as
 * drawingHairpin so later passes (collisions, reflow) treat it like others.
 */
function layoutNoteHairpins(drawing, staves) {
	var fs = getFontSize()
	var flagOf = function(t) {
		if (t.type !== 'Note' && t.type !== 'Chord') return null
		var notes = t.notes || [t]
		if (t.crescendo || notes.some(function(n) { return n.crescendo })) return 'Crescendo'
		if (t.diminuendo || notes.some(function(n) { return n.diminuendo })) return 'Diminuendo'
		return null
	}
	for (var si = 0; si < staves.length; si++) {
		drawing.markHidden = !!staves[si].hidden // ghosts of a shown hidden staff
		drawing.currentStaff = si
		var tokens = staves[si].tokens || []
		var markPos = -13  // NWC position of the most recent dynamic/variance
		var run = null
		var close = function(endTok) {
			if (!run) return
			var first = run.first.drawingNoteHead
			var lastHead = run.last.drawingNoteHead
			// End at the next note when there is one, else past the last note
			var endX = endTok && endTok.drawingNoteHead ? endTok.drawingNoteHead.x - fs * 0.2
				: lastHead.x + (lastHead.width || fs * 0.3) + fs * 0.3
			var hp = new Hairpin(run.style, Math.max(fs, endX - first.x), run.pos + 4)
			hp.moveTo(first.x, first.y)
			drawing.add(hp)
			run.first.drawingHairpin = hp
			run = null
		}
		for (var t of tokens) {
			if (t.type === 'Dynamic' || t.type === 'DynamicVariance') {
				if (t.position !== undefined) markPos = t.position
				continue
			}
			if (t.type !== 'Note' && t.type !== 'Chord' && t.type !== 'Rest') continue
			if (!t.drawingNoteHead || t.drawingNoteHead.hidden) continue
			var style = flagOf(t)
			if (run && style !== run.style) close(t)
			if (style) {
				if (!run) run = { style: style, first: t, last: t, pos: markPos }
				else run.last = t
			}
		}
		close(null)
	}
	drawing.markHidden = false
	drawing.currentStaff = null
}

/**
 * Vertical extent (relative to baseline, px; negative = up) of a dynamic
 * marking's glyphs, from the font outlines.
 */
function dynamicExtent(el) {
	if (el._extent) return el._extent
	var top = 0, bottom = 0
	for (var g of el._glyphs || []) {
		var bb = g.path && g.path.getBoundingBox && g.path.getBoundingBox()
		if (!bb) continue
		top = Math.min(top, bb.y1)
		bottom = Math.max(bottom, bb.y2)
	}
	if (top === 0 && bottom === 0) top = -getFontSize() * 0.4
	return (el._extent = { top: top, bottom: bottom })
}

/**
 * Keep dynamics and hairpins clear of the notes they sit under (or over),
 * then put chained expression marks — a dynamic leading into a hairpin that
 * ends at the next dynamic — on one shared line. NWC positions these marks
 * at a fixed staff position, so low notes or downward stems run into them.
 * Runs on the single-line layout; reflow preserves offsetY.
 */
function resolveExpressionCollisions(staves) {
	var fs = getFontSize()
	var hs = fs / 8
	var clearance = fs * 0.15

	for (var si = 0; si < staves.length; si++) {
		var tokens = staves[si].tokens || []
		var staffY = null

		// Notes of this staff and its layer partners (same Y) as boxes
		var boxes = []
		for (var gi = 0; gi < staves.length; gi++) {
			if (getStaffY(gi) !== getStaffY(si)) continue
			for (var tok of staves[gi].tokens || []) {
				var head = tok.drawingNoteHead
				if (!head || head.hidden || (tok.type !== 'Note' && tok.type !== 'Chord')) continue
				if (staffY === null) staffY = head.y
				var positions = tok.notes ? tok.notes.map(function(n) { return n.position }) : [tok.position]
				var ys = positions.map(function(p) { return head.y - ((p || 0) + 4) * hs })
				var top = Math.min.apply(null, ys) - hs
				var bottom = Math.max.apply(null, ys) + hs
				if (tok.duration > 1) {
					// Stem: NWC stem 1 = up, 2 = down; default by position
					var avg = positions.reduce(function(a, b) { return a + (b || 0) }, 0) / positions.length
					var down = tok.stem === 2 || (tok.stem !== 1 && avg >= 0)
					if (down) bottom = Math.max.apply(null, ys) + 7 * hs
					else top = Math.min.apply(null, ys) - 7 * hs
				}
				boxes.push({ x0: head.x - fs * 0.1, x1: head.x + (head.width || fs * 0.3) + fs * 0.1, top: top, bottom: bottom })
			}
		}

		// Expression marks of this staff, in order
		var marks = []
		for (var ti = 0; ti < tokens.length; ti++) {
			var t = tokens[ti]
			var el = t.drawingHairpin || ((t.type === 'Dynamic' || t.type === 'DynamicVariance') && t.drawingDynamic) ||
				(t.type === 'DynamicVariance' && t.drawingAnnotation)
			if (!el) continue
			marks.push({ el: el, isHairpin: !!t.drawingHairpin })
		}
		if (!marks.length) continue
		if (staffY === null) staffY = marks[0].el.y
		// Lyric lines of the nearest staff above (a different staff Y), as a
		// vertical band in this staff's coordinates
		var lyricBand = null
		for (var pi = si - 1; pi >= 0; pi--) {
			if (getStaffY(pi) === getStaffY(si)) continue
			var lines = lyricLineCount(staves[pi])
			if (lines) {
				var shift = staffY - getStaffY(si)  // single-line staff Y of this staff
				var py = getStaffY(pi) + shift
				lyricBand = {
					top: py + lyricVerseOffsetY(staves, pi, 0) - lyricFontPx() * 0.8,
					bottom: py + lyricVerseOffsetY(staves, pi, lines - 1) + lyricFontPx() * 0.25,
				}
			}
			break
		}
		// Marks are "above" only when placed above the top line; anything on
		// or inside the staff goes below, the normal place for dynamics.
		var midY = staffY - fs

		function extent(m) {
			if (m.isHairpin) return { top: -hs, bottom: hs }
			return dynamicExtent(m.el)
		}
		function baseY(m) { return m.el.y + (m.el.offsetY || 0) }

		// 1. Push each mark clear of the notes and the staff
		for (var m of marks) {
			var e = extent(m)
			var x0 = m.el.x, x1 = m.el.x + (m.el.width || fs)
			var below = baseY(m) > midY
			if (below) {
				var need = staffY + clearance
				for (var b of boxes) if (b.x1 > x0 && b.x0 < x1) need = Math.max(need, b.bottom + clearance)
				var top = baseY(m) + e.top
				if (top < need) m.el.offsetY = (m.el.offsetY || 0) + (need - top)
			} else {
				var limit = staffY - fs - clearance
				for (var b2 of boxes) if (b2.x1 > x0 && b2.x0 < x1) limit = Math.min(limit, b2.top - clearance)
				var bottom = baseY(m) + e.bottom
				if (bottom > limit) m.el.offsetY = (m.el.offsetY || 0) - (bottom - limit)
				// Keep clear of the lyrics of the staff above: sit below them
				// when there is room before this staff's notes
				if (lyricBand) {
					var topNow = baseY(m) + e.top
					var bottomNow = baseY(m) + e.bottom
					if (topNow < lyricBand.bottom + clearance && bottomNow > lyricBand.top) {
						var down = lyricBand.bottom + clearance - topNow
						if (bottomNow + down <= limit + clearance) m.el.offsetY = (m.el.offsetY || 0) + down
					}
				}
			}
		}

		// 2. Align chains: hairpin → dynamic at its end, dynamic → hairpin right after it
		var chain = [marks[0]]
		var flush = function() {
			if (chain.length > 1) {
				var below = baseY(chain[0]) > midY
				// Visual centre: hairpin centre line, or the middle of the dynamic glyph
				var center = function(m) { var e = extent(m); return baseY(m) + (m.isHairpin ? 0 : (e.top + e.bottom) / 2) }
				var target = chain.reduce(function(acc, m) { var c = center(m); return below ? Math.max(acc, c) : Math.min(acc, c) }, center(chain[0]))
				for (var m of chain) m.el.offsetY = (m.el.offsetY || 0) + (target - center(m))
			}
		}
		// 3. Text marks (a tempo, dolce, cresc.) overlapping a dynamic glyph
		// read after it: 'ff a tempo'. Move the text past the dynamic.
		var ctx2 = window.ctx
		if (ctx2) {
			for (var tt of tokens) {
				var txt = tt.drawingAnnotation
				if (!(txt instanceof Text) || txt.textAlign === 'right' || txt.textAlign === 'center') continue
				ctx2.save()
				ctx2.font = txt.font || ('italic bold ' + Math.round(fs * 0.43) + 'px ' + getMusicTextFamily())
				var tw = ctx2.measureText(txt.text || '').width
				ctx2.restore()
				var ty = txt.y + (txt.offsetY || 0)
				for (var dm of marks) {
					if (dm.isHairpin || !(dm.el instanceof DynamicMarking)) continue
					var de = dynamicExtent(dm.el)
					var dy = baseY(dm)
					var dx0 = dm.el.x, dx1 = dm.el.x + (dm.el.width || 0)
					var overlapX = txt.x < dx1 + fs * 0.1 && txt.x + tw > dx0
					var overlapY = ty - fs * 0.35 < dy + de.bottom && ty + fs * 0.1 > dy + de.top
					if (!overlapX || !overlapY) continue
					// Text starting at/after the dynamic follows it; text starting
					// before it ends just before it ('Semplice mf')
					if (txt.x >= dx0 - fs * 0.3) txt.x = dx1 + fs * 0.15
					else txt.x = dx0 - fs * 0.15 - tw
				}
			}
		}

		for (var mi = 1; mi < marks.length; mi++) {
			var prev = marks[mi - 1], cur = marks[mi]
			var prevEnd = prev.el.x + (prev.el.width || 0)
			var linked = (prev.isHairpin || cur.isHairpin) && cur.el.x - prevEnd < fs * 1.2 &&
				(baseY(prev) > midY) === (baseY(cur) > midY)
			if (linked) chain.push(cur)
			else { flush(); chain = [cur] }
		}
		flush()
	}
}

/**
 * Adjust volta bracket widths to span from the Ending token to the next
 * Ending token or the next barline (whichever comes first).
 */
function layoutVoltaSpans(drawing, staves) {
	// Volta brackets should use the first staff's tokens as reference since
	// endings are typically on staff 0 only (or duplicated).
	for (var si = 0; si < staves.length; si++) {
		var tokens = staves[si].tokens
		if (!tokens) continue

		for (var i = 0; i < tokens.length; i++) {
			var token = tokens[i]
			if (token.type !== 'Ending' || !token.drawingVolta) continue

			var volta = token.drawingVolta
			var startX = volta.x

			// Find end: next Ending or next Barline (after at least one barline)
			var endX = startX + getFontSize() * 4
			var barlineCount = 0
			for (var j = i + 1; j < tokens.length; j++) {
				var nt = tokens[j]
				if (nt.type === 'Ending') {
					// Next ending bracket starts — end before it
					if (nt.drawingVolta) {
						endX = nt.drawingVolta.x - getFontSize() * 0.2
					}
					break
				}
				if (nt.type === 'Barline' && nt.drawingBarline) {
					barlineCount++
					endX = nt.drawingBarline.x
					// Check if this barline is a repeat close (style 5 or 7)
					// or section close (style 3) — those end the volta
					var bStyle = nt.barline || 0
					if (bStyle === 3 || bStyle === 5 || bStyle === 7) {
						break
					}
				}
			}

			var newWidth = Math.max(endX - startX, getFontSize() * 2)
			volta.spanWidth = newWidth
			volta.width = newWidth
		}
	}
}

window.everyStaveTokens = () => {
	const staves = data.score.staves

	const tokens = staves.reduce((vals, stave) => {
		return [...vals, ...stave.tokens]
	}, [])

	return tokens
}

/**
 * The score as laid out: hidden staves (NWC Page Setup > Contents) are left
 * out of the layout but stay in the data for playback. With "Show hidden
 * items" they stay in, drawn as ghosts.
 */
function visibleScore(data) {
	if (getShowHiddenItems()) return data
	var staves = data.score.staves
	var shown = staves.filter(function(s) { return !s.hidden })
	if (shown.length === staves.length || shown.length === 0) return data
	return Object.assign({}, data, { score: Object.assign({}, data.score, { staves: shown }) })
}

/** The file's staff size in points (NWC Page Setup), 16 when unknown. */
function fileStaffSizePt(data) {
	var pt = data.score.staffSize
	return pt > 4 && pt <= 72 ? pt : 16
}

/**
 * Lay out and draw the score.  Page layout engraves at the file's own staff
 * size (points at 96 DPI), scaled by the staff size setting, as NWC prints
 * it.  A system taller than a page would run into the next page's music, so
 * then the score is laid out again at the size that makes the tallest system
 * fit (down to the 12 px minimum).  Other layouts engrave at the setting.
 */
function score(dataOrContext) {
	// Support both legacy data object and new MusicContext
	const data = visibleScore(dataOrContext.getData ? dataOrContext.getData() : dataOrContext)
	const ctx = dataOrContext.getContext ? dataOrContext.getContext() : window.ctx
	const canvas = dataOrContext.getCanvas ? dataOrContext.getCanvas() : window.canvas

	if (getLayoutMode() !== 'page') {
		setEngravingFontSize(getFontSizeSetting())
		return layoutScore(data, ctx, canvas)
	}
	setEngravingFontSize(fileStaffSizePt(data) * 96 / 72 * getFontSizeSetting() / DEFAULT_FONT_SIZE)
	for (var attempt = 0; ; attempt++) {
		var fit = layoutScore(data, ctx, canvas)
		if (!fit || fit.need <= fit.room || attempt === 3) return
		// Spacing scales with the staff size, so one pass usually suffices
		var size = Math.max(12, getFontSize() * fit.room / fit.need * 0.99)
		if (size >= getFontSize()) return
		setEngravingFontSize(size)
	}
}

/** One layout pass at the current staff size; page layout returns its fit. */
function layoutScore(data, ctx, canvas) {
	ctx.clearRect(0, 0, canvas.width, canvas.height)
	window.drawing = drawing = new Drawing(ctx)

	const staves = data.score.staves
	currentStaves = staves
	currentAllowLayering = data.score.allowLayering !== false
	currentStaffLabelMode = data.score.staffLabels || ''
	currentTextFonts = data.score.textFonts || []
	currentStaffSizePt = fileStaffSizePt(data)
	var extents = computeStaffExtents(staves)
	currentExtents = extents
	// Bottom of the title block (title baseline 1.43 fs, author 2.14 fs; see
	// drawTitleAndAuthor) so the first staff's top content starts below it
	var info = data.info || {}
	var titleBottom = (info.author || info.lyricist) ? getFontSize() * 2.35 : info.title ? getFontSize() * 1.65 : 0
	buildStaffYMap(staves, data.score.allowLayering, extents, titleBottom)
	applyBoundaryBreaks(staves)
	// Scroll mode is one system: indent it so the staff labels fit
	scrollLabelIndent = getLayoutMode() === 'scroll' ? staffLabelIndent(staves, true, getFontSize() * 0.9) : 0
	const stavePointers = staves.map(
		(stave, staveIndex) => new StaveCursor(stave, staveIndex)
	)

	/*
	stavePointers.forEach((cursor, staveIndex) => {
		cursor.tokens.forEach((token, tokenIndex) => {
			handleToken(token, tokenIndex, staveIndex, cursor);
		});
	});
	*/

	tickTracker.reset()

	// Safety limit: total token count × 2 is a generous upper bound.
	// An infinite spin means no cursor advanced; break and warn rather than hang.
	const totalTokens = stavePointers.reduce((n, c) => n + c.tokens.length, 0)
	let layoutIterations = 0
	const maxIterations = Math.max(totalTokens * 2, 100)

	while (true) {
		if (++layoutIterations > maxIterations) {
			console.warn(`Layout loop exceeded ${maxIterations} iterations — aborting to prevent hang`)
			break
		}

		if (!stavePointers.some((s) => s.hasNext())) {
			console.log('nothing left')
			break
		}

		/* position stuff of the same tab value to the furthest */
		// At equal times, zero-length items (clef changes, barlines, marks)
		// go first on every staff, so the notes at that time align after
		// all of them rather than only on the staff that has them
		var smallestTick = Infinity,
			smallestIndex = -1,
			smallestHasDuration = true
		stavePointers.forEach((cursor) => {
			const token = cursor.peek()
			if (!token) return
			const tick = token.tabValue || 0
			const hasDuration = !!token.durValue

			if (tick < smallestTick || (tick === smallestTick && smallestHasDuration && !hasDuration)) {
				smallestTick = tick
				smallestIndex = cursor.staveIndex
				smallestHasDuration = hasDuration
			}
		})

		if (smallestIndex > -1) {
			stavePointers[smallestIndex].next(handleToken)
		} else {
			console.log('no candidate!!')
			break
		}
	}

	window.maxCanvasWidth = 100
	window.maxCanvasHeight = 100

	// TODO draw stave for every bar

	console.log('stavePointers', stavePointers)

	/* Layered staves draw their shared marks once */
	hideLayeredDuplicates(drawing, staves)

	/* Layout Beams */
	drawing.currentStaff = null
	layoutBeaming(drawing, data)
	/* Layout Ties */
	layoutTies(drawing, data)
	/* Layout lyric continuation dashes (hyphens between syllables) */
	layoutLyricDashes(drawing, staves)
	/* Layout triplet/tuplet brackets */
	layoutTripletBrackets(drawing, staves)
	/* Layout hairpin spans (adjust width to reach the next DynamicVariance or note) */
	layoutHairpinSpans(drawing, staves)
	/* Hairpins from note Crescendo/Diminuendo attributes */
	layoutNoteHairpins(drawing, staves)
	/* Anchor flow marks that follow a barline (Fine at the barline, Segno on the next bar) */
	anchorFlowMarks(staves)
	/* Keep dynamics/hairpins clear of notes and on a shared line */
	resolveExpressionCollisions(staves)
	/* Layout volta bracket spans */
	layoutVoltaSpans(drawing, staves)

	// ---- Wrap mode: reflow into systems ----
	const isWrapMode = getLayoutMode() === 'wrap'
	const isPageMode = getLayoutMode() === 'page'

	if (isPageMode) {
		return scorePageLayout(drawing, data, staves, stavePointers, ctx, canvas)
	} else if (isWrapMode) {
		scoreWrapLayout(drawing, data, staves, stavePointers, ctx, canvas)
	} else {
		scoreScrollLayout(drawing, data, staves, stavePointers, ctx, canvas)
	}
}

/**
 * Layered staves (drawn at one height) each carry their own clef, key and
 * time signatures, barlines and staff lines, which the layout aligns to the
 * same place: a MusicXML staff's voices all do, and NWC layers may. On the
 * page the copies cover each other; anything that takes the elements apart
 * (the 3D view flying each piece in, a vector export) shows every one. The
 * first stays, and each later element of the same kind at the same place
 * is hidden; it keeps its position, which the layout and the measure
 * geometry still read.
 */
function hideLayeredDuplicates(drawing, staves) {
	var layered = false
	for (var si = 1; si < staves.length && !layered; si++) layered = getStaffY(si) === getStaffY(si - 1)
	if (!layered) return
	var seen = new Set()
	for (var el of drawing.set) {
		if (el.hidden) continue
		var kind = el.constructor && el.constructor.name
		var key
		if (el instanceof Stave) key = 'stave'
		else if (el instanceof Barline) key = 'bar' + el.style + ':' + el.len + ':' + (el.extendBelow || 0)
		else if (el instanceof KeySignature) key = 'key' + (el.accidentals || []).join(',') + ':' + el.clef
		else if (el instanceof TimeSignature) key = 'time' + el.name
		else if (/Clef$/.test(kind)) key = 'clef' + kind
		else continue
		key += '@' + Math.round(el.x * 100) + ',' + Math.round(el.y * 100) + ',' + Math.round((el.width || 0) * 100)
		if (seen.has(key)) el.hidden = true
		else seen.add(key)
	}
}

/**
 * Check whether a token stream ends with a barline (i.e. the last barline
 * comes after all notes/rests).  Importers such as MusicXML and MuseScore
 * emit a closing barline token at the end of the last measure; when that is
 * present the layout code should not draw an additional ending barline from
 * the staff-level `endingBar` property.
 */
function hasTrailingBarline(tokens) {
	for (var i = tokens.length - 1; i >= 0; i--) {
		var t = tokens[i].type
		if (t === 'Barline') return true
		if (t === 'Note' || t === 'Rest' || t === 'Chord' || t === 'RestChord') return false
	}
	return false
}

/**
 * How far a bar line on `staveIndex` extends below its staff to reach the
 * next (non-layered) staff when connectBarsWithNext is set, else 0.
 * Lyrics under the staff break the connection (the line would cross the
 * text) unless `acrossLyrics` is set, as for the final bar line.
 */
function barConnectLength(staves, staveIndex, acrossLyrics) {
	var nextSi = barConnectTarget(staves, staveIndex, acrossLyrics)
	if (nextSi < 0) return 0
	// From this staff's bottom line to the top line of the next
	return Math.max(0, getStaffY(nextSi) - getFontSize() - getStaffY(staveIndex))
}

/** The staff a bar line on `staveIndex` connects down to, or -1 (see barConnectLength). */
function barConnectTarget(staves, staveIndex, acrossLyrics) {
	var stave = staves[staveIndex]
	if (!stave || !stave.connectBarsWithNext || staveIndex >= staves.length - 1) return -1
	var y = getStaffY(staveIndex)
	if (!acrossLyrics) {
		for (var si = staveIndex; si < staves.length - 1; si++) {
			if (si > staveIndex && getStaffY(si) !== y) break
			var lyrics = staves[si].lyrics
			if (lyrics && lyrics.length && lyrics.some(function(l) { return l && l.length > 0 })) return -1
		}
	}
	// Skip layered staves drawn at the same Y
	var nextSi = staveIndex + 1
	while (nextSi < staves.length - 1 && getStaffY(nextSi) === y) nextSi++
	return nextSi
}

/**
 * Draw the ending bar line of every staff at one shared X (just past the
 * longest staff) so they line up and connect through the staff group, then
 * the final stave segment of each staff up to it.
 */
function layoutEndingBarlines(drawing, staves, stavePointers) {
	// endingBar staff property → BarStyle mapping
	var endingBarStyles = [3, 7, 0, 1, 8] // SectionClose, MasterClose, Single, Double, Hidden
	// Leave the last note its usual space after it (as before any barline),
	// so a long final note isn't cramped against the ending barline
	var endX = 0
	stavePointers.forEach((cursor, staveIndex) => {
		if (!hasTrailingBarline(staves[staveIndex].tokens)) {
			var pad = Math.max(spacerWidth() * 2, (cursor.lastPadRight || 0) * X_STRETCH)
			endX = Math.max(endX, cursor.staveX + pad)
		}
	})

	stavePointers.forEach((cursor, staveIndex) => {
		var stave = staves[staveIndex]
		var ebStyle = endingBarStyles[stave.endingBar] ?? 0
		drawing.currentStaff = staveIndex

		if (hasTrailingBarline(stave.tokens)) {
			// Token stream already ends with a barline (MusicXML/MuseScore).
			// Snap cursor back to the barline, then nudge past the thick
			// line's right edge so the stave fully covers the barline.
			cursor.staveX = cursor.lastBarline + getFontSize() / 16
		} else if (ebStyle !== 8) { // not hidden
			// NWC-style: place the ending barline, so the subsequent
			// addStave() extends the stave lines to meet it.
			cursor.staveX = endX
			var eb = new Barline(0, 8, ebStyle)
			eb.extendBelow = barConnectLength(staves, staveIndex, true)
			eb._connectTo = barConnectTarget(staves, staveIndex, true)
			eb.hidden = !!stave.hidden
			cursor.posGlyph(eb)
			drawing.add(eb)
			// Nudge past the barline's right edge
			cursor.incStaveX(getFontSize() / 16)
		}

		// Final stave segment extends to the ending/trailing barline
		addStave(cursor, staveIndex)
	})
	drawing.currentStaff = null
}

/**
 * Original single-line (scroll) layout — draws staves, brackets, braces, labels,
 * title/author, and sizes the spacer for horizontal scrolling.
 */
function scoreScrollLayout(drawing, data, staves, stavePointers, ctx, canvas) {
	var fs = getFontSize()

	/* Layout staves */
	layoutEndingBarlines(drawing, staves, stavePointers)
	stavePointers.forEach(cursor => {
		maxCanvasWidth = Math.max(cursor.staveX + 100, maxCanvasWidth)
	})

	// draw braces/brackets
	var lastStaveY = getStaffY(stavePointers.length - 1)
	var bottom = lastStaveY + getFontSize() * 1.5

	maxCanvasHeight = bottom + 100

	// Clear page geometry (not in page mode)
	_pageGeometry = window._pageGeometry = null

	// Build system geometry (single system for scroll mode)
	var firstStaffY = getStaffY(0)
	var staveStartX = fs + scrollLabelIndent  // where StaveCursor starts in scroll mode
	_systemGeometry = [{
		topY: firstStaffY - fs,
		bottomY: lastStaveY,
		startX: staveStartX,
		endX: maxCanvasWidth,
	}]

	// Build measure geometry from barline positions
	centerMeasureRests(staves)
	_measureGeometry = buildMeasureGeometry(staves)

	var systemLeftX = fs * 0.9 + scrollLabelIndent
	drawBracketsAndBraces(drawing, staves, 0, systemLeftX)
	drawStaffLabels(drawing, staves, 0, systemLeftX)
	drawBarNumbers(drawing, staves, 0, fs, 1, 'scroll')
	// Title block over the opening screen, not centred on the whole (long) line
	var scoreElm = document.getElementById('score')
	var visibleWidth = ((scoreElm?.clientWidth || 800) - 20) / getZoomLevel()
	drawTitleAndAuthor(drawing, data, Math.min(maxCanvasWidth, visibleWidth))
	sizeSpacerAndRender(canvas, maxCanvasWidth, maxCanvasHeight)
}

/**
 * Multi-system (wrap) layout — reflows the single-line layout into wrapped
 * systems that fit the available canvas/page width.
 */
function scoreWrapLayout(drawing, data, staves, stavePointers, ctx, canvas) {
	var fs = getFontSize()
	var scoreElm = document.getElementById('score')

	// Determine the available page width (in score-space, before zoom).
	// The canvas is sized to clientWidth - 20 (see resizeToFit), so systems
	// must fit within that, leaving room for the left bracket margin and a
	// small right margin so the final barline of each system stays visible.
	var zoom = getZoomLevel()
	var leftMargin = fs * 0.9  // space for brackets/braces/labels
	var rightMargin = fs * 0.5
	var visibleWidth = ((scoreElm?.clientWidth || 800) - 20) / zoom
	var pageWidth = visibleWidth - leftMargin - rightMargin

	// Calculate system height: distance from top of first stave to bottom
	// of last stave, plus some padding.
	var firstStaffY = getStaffY(0)
	var lastStaffY = getStaffY(staves.length - 1)
	var systemHeight = (lastStaffY - firstStaffY) + fs  // top-of-first to bottom-of-last

	var interSystemGap = computeInterSystemGap(staves)

	// First, draw the ending barline on each stave in the single-line layout
	// (so it gets reflowed with everything else).
	layoutEndingBarlines(drawing, staves, stavePointers)

	// Track the single-line total width before reflow
	var singleLineWidth = 0
	stavePointers.forEach(cursor => {
		singleLineWidth = Math.max(cursor.staveX, singleLineWidth)
	})

	// Collect measure boundaries from barline positions on the first stave
	var boundaries = collectMeasureBoundaries(staves)

	// --- Collect running clef/key state for courtesy items ---
	var runningState = collectRunningState(staves)

	// Estimate courtesy width before computing breaks.  Systems > 0 will have
	// courtesy clef + key signature at the start, reducing the available width
	// for actual music content.  Use the state at the first barline as a
	// representative estimate (clef/key rarely changes mid-piece).
	var estimatedCourtesyWidth = 0
	if (boundaries.length > 0) {
		for (let si = 0; si < staves.length; si++) {
			var state = runningState[si][0]
			if (!state) continue
			var { totalWidth } = createCourtesyItems(
				state.clef, state.accidentals, state.clefForKey, 0
			)
			estimatedCourtesyWidth = Math.max(estimatedCourtesyWidth, totalWidth)
		}
		estimatedCourtesyWidth += spacerWidth()
	}

	// Compute system breaks using reduced page width that accounts for
	// courtesy items on systems > 0.
	var effectivePageWidth = pageWidth - estimatedCourtesyWidth
	var breakBoundaries = withEndBoundary(boundaries, staves, singleLineWidth)
	var systemBreaks = computeSystemBreaks(breakBoundaries, effectivePageWidth, leftMargin)

	// Two-pass refinement: if systems are poorly filled (large gaps from
	// spring compression), re-run DP with scaled widths to pack more bars.
	systemBreaks = reflowIfSparse(breakBoundaries, systemBreaks, effectivePageWidth, leftMargin, singleLineWidth, staves)

	// Build the break X list for the reflow
	var breakXs = systemBreaks.map(b => b.x)
	var systemCount = breakXs.length + 1

	// --- Remove single-line stave segments and Path objects (they'll be redrawn per-system) ---
	// Stave segments from the inline layout need to be redrawn per-system.
	// Path objects (barline connectors, etc.) use absolute coordinates in their
	// draw callbacks, so they can't be repositioned — remove and let per-system
	// bracket/brace drawing handle connectors.
	var toRemove = []
	for (const el of drawing.set) {
		if (el instanceof Stave || el instanceof Claire.Path) toRemove.push(el)
	}
	toRemove.forEach(s => drawing.remove(s))

	// For each system break, determine the exact courtesy width needed.
	var courtesyWidths = [0] // system 0: no courtesy
	for (let sysIdx = 1; sysIdx < systemCount; sysIdx++) {
		// The break before this system is breakXs[sysIdx-1], corresponding
		// to boundary index systemBreaks[sysIdx-1].boundaryIndex.
		// The running state at that boundary tells us the active clef/key.
		var breakBoundaryIdx = systemBreaks[sysIdx - 1].boundaryIndex
		var maxCourtesyWidth = 0
		for (let si = 0; si < staves.length; si++) {
			var state = runningState[si][breakBoundaryIdx]
			if (!state) continue
			var { totalWidth } = createCourtesyItems(
				state.clef, state.accidentals, state.clefForKey, 0
			)
			maxCourtesyWidth = Math.max(maxCourtesyWidth, totalWidth)
		}
		courtesyWidths.push(maxCourtesyWidth + spacerWidth())
	}

	// Staff labels: indent systems whose labels don't fit in the left margin
	// (normally just the first system, which carries the full names). The
	// indent shifts content like a courtesy width does.
	var labelIndents = []
	for (let sysIdx = 0; sysIdx < systemCount; sysIdx++) {
		labelIndents.push(staffLabelIndent(staves, sysIdx === 0, leftMargin))
		courtesyWidths[sysIdx] += labelIndents[sysIdx]
	}

	// --- Compute per-system natural widths ---
	var systemNaturalWidths = []
	for (let sysIdx = 0; sysIdx < systemCount; sysIdx++) {
		var sysStartX = sysIdx === 0 ? 0 : breakXs[sysIdx - 1]
		var sysEndX = sysIdx < breakXs.length ? breakXs[sysIdx] : singleLineWidth
		systemNaturalWidths.push(sysEndX - sysStartX)
	}

	// --- Collect all note/rest anchor positions (single-line coords) ---
	var allAnchors = collectAnchors(staves)

	// The last system is left at its natural width unless it is too wide to
	// fit; the line breaker accepts slightly overfull lines, which must be
	// compressed like any other system.
	var lastIdx = systemCount - 1
	var lastFits = systemNaturalWidths[lastIdx] + courtesyWidths[lastIdx] <= pageWidth

	// --- Build per-system barline maps for measure-level justification ---
	// Extra space is distributed both between and within measures:
	// - Within each measure, spacing between notes is stretched by up to
	//   MAX_INTRA_STRETCH so the score fills out evenly.
	// - Any remaining space that exceeds the cap is added at barline boundaries.
	var systemBarlineMaps = []
	for (let sysIdx = 0; sysIdx < systemCount; sysIdx++) {
		var sysStartX = sysIdx === 0 ? 0 : breakXs[sysIdx - 1]
		var sysEndX = sysIdx < breakXs.length ? breakXs[sysIdx] : singleLineWidth
		var naturalWidth = systemNaturalWidths[sysIdx]
		var courtesyW = courtesyWidths[sysIdx]
		var contentWidth = pageWidth - courtesyW
		var isLastSystem = sysIdx === lastIdx && lastFits
		var shouldJustify = !isLastSystem
		var extraSpace = shouldJustify ? contentWidth - naturalWidth : 0

		// Collect barline X positions within this system (relative to sysStartX)
		var relBarXs = []
		for (var bi = 0; bi < boundaries.length; bi++) {
			var bx = boundaries[bi].x
			if (bx > sysStartX && bx <= sysEndX) {
				relBarXs.push(bx - sysStartX)
			}
		}

		// Collect anchor positions within this system (relative to sysStartX)
		var relAnchors = allAnchors
			.filter(ax => ax >= sysStartX && ax <= sysEndX)
			.map(ax => ax - sysStartX)

		systemBarlineMaps.push(buildBarlineMap(relBarXs, extraSpace, relAnchors))
	}

	// --- Build per-system spring maps (if spring-rod spacing is active) ---
	var useSpring = getSpacingModel() === 'spring'
	var systemSpringMaps = []
	if (useSpring) {
		for (let sysIdx = 0; sysIdx < systemCount; sysIdx++) {
			var sysStartX = sysIdx === 0 ? 0 : breakXs[sysIdx - 1]
			var sysEndX = sysIdx < breakXs.length ? breakXs[sysIdx] : singleLineWidth
			var courtesyW = courtesyWidths[sysIdx]
			var contentWidth = pageWidth - courtesyW
			var isLastSystem = sysIdx === lastIdx && lastFits
			var naturalWidth = systemNaturalWidths[sysIdx]
			var shouldJustify = !isLastSystem
			systemSpringMaps.push(shouldJustify
				? buildSpringMap(staves, sysStartX, sysEndX, contentWidth)
				: null)
		}
	}

	// Collapsed staves (Boundary Collapse) leave some systems shorter
	var collapse = computeCollapse(staves, systemBreaks, systemCount, systemHeight)
	var sysHeight = function(k) { return collapse ? collapse[k].height : systemHeight }
	// Per-system vertical placement: each gap sized from its two systems
	var systemGaps = computeSystemGaps(staves, breakXs, collapse)
	var systemYs = [0]
	for (var gk = 1; gk < systemCount; gk++) systemYs.push(systemYs[gk - 1] + sysHeight(gk - 1) + systemGaps[gk - 1])

	var spanContinuations = []
	var openRepeats = []

	// --- Reflow all existing drawing elements into systems with justification ---
	for (const el of drawing.set) {
		// Skip elements without position (shouldn't happen, but be safe)
		if (el.x == null || el.y == null) continue

		// Determine which system this element belongs to based on original X
		let sysIdx = 0
		for (let i = 0; i < breakXs.length; i++) {
			if (el.x > breakXs[i]) sysIdx = i + 1
			else break
		}

		openRepeatAtBreak(el, sysIdx, breakXs, openRepeats)

		// Compute relative X within this system
		var systemStartX = sysIdx === 0 ? 0 : breakXs[sysIdx - 1]
		var relX = el.x - systemStartX
		var courtesyW = courtesyWidths[sysIdx]
		var barlineMap = systemBarlineMaps[sysIdx]

		// Choose justification function: spring-rod or legacy anchor-gap
		var springMap = useSpring ? systemSpringMaps[sysIdx] : null
		var justify = springMap
			? function(rx) { return springJustifyX(rx, springMap) }
			: function(rx) { return computeJustifyX(rx, barlineMap) }

		// Beam elements store relative startX/endX from their moveTo origin.
		// Both endpoints need independent justification so the beam spans
		// correctly after stretching.  Sub-beams may have non-zero startX.
		if (el.startX != null && el.endX != null) {
			// Recover absolute X positions of both beam endpoints
			var origStartAbsX = el.x + el.startX
			var origEndAbsX = el.x + el.endX
			var relStart = origStartAbsX - systemStartX
			var relEnd = origEndAbsX - systemStartX
			// Also justify the beam origin (el.x) itself
			var relOrigin = el.x - systemStartX

			var justOrigin = justify(relOrigin) + leftMargin + courtesyW
			var justStart = justify(relStart) + leftMargin + courtesyW
			var justEnd = justify(relEnd) + leftMargin + courtesyW

			el.x = justOrigin
			el.startX = justStart - justOrigin
			el.endX = justEnd - justOrigin
		}
		// Tie elements store width = endx - startx.  Both endpoints may be
		// at different positions within the system, so recompute the width.
		else if (el.endx != null && el.width != null) {
			var origEndAbsX = el.x + el.width
			el.x = justify(relX) + leftMargin + courtesyW

			// A tie/slur may end in a later system: place its end point in
			// that system (its own justification and offsets) so that
			// splitCrossSystemTies sees the two systems and draws partial arcs.
			var endSysIdx = sysIdx
			while (endSysIdx < breakXs.length && origEndAbsX > breakXs[endSysIdx]) endSysIdx++
			var endStartX = endSysIdx === 0 ? 0 : breakXs[endSysIdx - 1]
			var endSpring = useSpring ? systemSpringMaps[endSysIdx] : null
			var endBarMap = systemBarlineMaps[endSysIdx]
			var relEnd = origEndAbsX - endStartX
			var justEnd = (endSpring ? springJustifyX(relEnd, endSpring) : computeJustifyX(relEnd, endBarMap)) +
				leftMargin + courtesyWidths[endSysIdx]
			el.width = justEnd - el.x
			el.endx = justEnd
			el._endYShift = systemYs[endSysIdx] - systemYs[sysIdx]
			if (collapse && el._staff != null) el._endYShift += collapse[endSysIdx].dy[el._staff] - collapse[sysIdx].dy[el._staff]
			// Store system index for cross-system tie/slur detection
			el._sysIdx = sysIdx
		}
		// Spanners (hairpins, volta brackets): justify the end point too, and
		// stop at the end of the system rather than running off the edge.
		else if (el.spanWidth != null) {
			var spanOrigX = el.x, spanOrigEnd = el.x + el.spanWidth
			var spanSysEnd = sysIdx < breakXs.length ? breakXs[sysIdx] : Infinity
			var spanEnd = Math.min(spanOrigEnd, spanSysEnd)
			el.x = justify(relX) + leftMargin + courtesyW
			var spanW = Math.max(fs * 0.5, justify(spanEnd - systemStartX) + leftMargin + courtesyW - el.x)
			el.spanWidth = el.width = spanW
			// A hairpin running past the line break continues on the next system(s)
			if (spanOrigEnd > spanSysEnd && el instanceof Hairpin) {
				spanContinuations.push({ el: el, sysIdx: sysIdx, origX: spanOrigX, origEnd: spanOrigEnd })
			}
		}
		else {
			el.x = justify(relX) + leftMargin + courtesyW
		}

		// Shift Y: add the system's vertical offset (and close collapsed staves)
		var yShift = systemYs[sysIdx] + applyCollapse(el, collapse, sysIdx, staves)
		el.y = el.y + yShift

		// For Tie objects, also shift the absolute end-Y coordinate
		// (by the end system's offset when it ends in a later system)
		if (el.endy != null) {
			el.endy = el.endy + yShift + (el._endYShift || 0)
		}
	}

	addHairpinContinuations(drawing, spanContinuations, breakXs, function(k, relX) {
		var sm = useSpring ? systemSpringMaps[k] : null
		return (sm ? springJustifyX(relX, sm) : computeJustifyX(relX, systemBarlineMaps[k])) + leftMargin + courtesyWidths[k]
	}, function(k) { return systemYs[k] })
	moveOpenRepeats(drawing, openRepeats, function(k) { return leftMargin + courtesyWidths[k] }, function(k) { return systemYs[k] })

	// --- Draw per-system stave lines, brackets, braces, labels, and courtesy items ---
	for (let sysIdx = 0; sysIdx < systemCount; sysIdx++) {
		var naturalWidth = systemNaturalWidths[sysIdx]
		var isLastSystem = sysIdx === lastIdx && lastFits
		var courtesyW = courtesyWidths[sysIdx]
		var contentWidth = pageWidth - courtesyW
		var justifiedWidth = isLastSystem
			? naturalWidth + courtesyW : pageWidth
		var yOffset = systemYs[sysIdx]
		var sysLeft = leftMargin + labelIndents[sysIdx]

		currentSysCollapse = collapse ? collapse[sysIdx] : null
		for (var si = 0; si < staves.length; si++) {
			if (!staffShownInSystem(si) && !getShowHiddenItems()) continue
			var staveEl = new Stave(justifiedWidth - labelIndents[sysIdx])
			staveEl.hidden = !!staves[si].hidden || !staffShownInSystem(si)
			staveEl.moveTo(sysLeft, systemStaffY(si) + yOffset)
			drawing.add(staveEl)
		}

		// Draw courtesy clef + key signature for systems after the first
		if (sysIdx > 0) {
			var breakBoundaryIdx = systemBreaks[sysIdx - 1].boundaryIndex
			for (var si = 0; si < staves.length; si++) {
				var state = runningState[si][breakBoundaryIdx]
				if (!state || (!staffShownInSystem(si) && !getShowHiddenItems())) continue
				var { elements } = createCourtesyItems(
					state.clef, state.accidentals, state.clefForKey,
					systemStaffY(si) + yOffset
				)
				for (var cei = 0; cei < elements.length; cei++) {
					// Position courtesy items after the left margin
					elements[cei].x += sysLeft
					elements[cei].hidden = !!staves[si].hidden || !staffShownInSystem(si)
					drawing.add(elements[cei])
				}
			}
		}

		// Draw brackets, braces, and labels for each system
		drawBracketsAndBraces(drawing, staves, yOffset, sysLeft)
		drawStaffLabels(drawing, staves, yOffset, sysLeft, sysIdx === 0)

		// Draw bar number at system start
		var firstMeasure = sysIdx === 0 ? 1 : boundaries[systemBreaks[sysIdx - 1].boundaryIndex].measure
		drawBarNumbers(drawing, staves, yOffset, sysLeft, firstMeasure)
	}

	// Calculate canvas dimensions for wrapped layout
	currentSysCollapse = null
	var totalHeight = systemYs[systemCount - 1] + sysHeight(systemCount - 1) + systemGaps[systemCount - 1] + firstStaffY
	maxCanvasWidth = leftMargin + pageWidth + rightMargin
	maxCanvasHeight = totalHeight + fs * 2

	// Split ties/slurs that cross system breaks into partial arcs
	splitCrossSystemTies(drawing, systemHeight, interSystemGap)

	// Clear page geometry (not in page mode)
	_pageGeometry = window._pageGeometry = null

	// Build system geometry for playback cursor spanning
	_systemGeometry = []
	for (var gi = 0; gi < systemCount; gi++) {
		var gYOffset = systemYs[gi]
		var sysNatWidth = systemNaturalWidths[gi]
		var sysCourtW = courtesyWidths[gi]
		var isLastSys = gi === lastIdx && lastFits
		var sysJustW = isLastSys ? sysNatWidth + sysCourtW : pageWidth
		_systemGeometry.push({
			topY: firstStaffY + gYOffset - fs,
			bottomY: firstStaffY + gYOffset - fs + sysHeight(gi),
			startX: leftMargin + labelIndents[gi],
			endX: leftMargin + sysJustW,
		})
	}

	// Build measure geometry from barline positions
	centerMeasureRests(staves)
	_measureGeometry = buildMeasureGeometry(staves)

	drawTitleAndAuthor(drawing, data, maxCanvasWidth)
	sizeSpacerAndRender(canvas, maxCanvasWidth, maxCanvasHeight)
}

/**
 * Continue hairpins that cross a system break: the reflowed first part ends
 * at the system edge with a partial opening, and each later system gets a
 * segment from its content start, openings interpolated along the original
 * single-line span so the wedge keeps widening (or narrowing) smoothly.
 * placeX(k, relX) maps a single-line X relative to system k's start to its
 * final X; systemY(k) is system k's vertical offset.
 */
function addHairpinContinuations(drawing, continuations, breakXs, placeX, systemY) {
	var fs = getFontSize()
	for (var c of continuations) {
		var el = c.el
		var total = c.origEnd - c.origX
		var cresc = el.style === 'Crescendo'
		var openAt = function(x) { var f = Math.min(1, Math.max(0, (x - c.origX) / total)); return cresc ? f : 1 - f }
		el.endOpen = openAt(breakXs[c.sysIdx])
		el.startOpen = cresc ? 0 : 1
		for (var k = c.sysIdx + 1; k <= breakXs.length; k++) {
			var segStart = breakXs[k - 1]
			if (c.origEnd <= segStart) break
			var segEnd = k < breakXs.length ? Math.min(c.origEnd, breakXs[k]) : c.origEnd
			var x0 = placeX(k, 0)
			var x1 = placeX(k, segEnd - segStart)
			var part = new Hairpin(el.style, Math.max(fs * 0.5, x1 - x0))
			part.x = x0
			part.y = el.y - systemY(c.sysIdx) + systemY(k)
			part.offsetY = el.offsetY
			part.startOpen = openAt(segStart)
			part.endOpen = openAt(segEnd)
			drawing.add(part)
		}
	}
}

/**
 * A repeat-open barline that falls on a line break: engraving closes the
 * line with a plain barline and opens the next one with the repeat sign
 * (after its courtesy clef/key). openRepeatAtBreak() records candidates
 * during reflow (single-line x, before reassignment); moveOpenRepeats()
 * applies the change once systems are placed.
 */
function openRepeatAtBreak(el, sysIdx, breakXs, list) {
	if (el.constructor.name !== 'Barline' || (el.style !== 4 && el.style !== 6)) return
	if (sysIdx >= breakXs.length || Math.abs(el.x - breakXs[sysIdx]) > getFontSize() * 0.5) return
	list.push({ el: el, sysIdx: sysIdx })
}

function moveOpenRepeats(drawing, list, contentStartX, systemY) {
	var fs = getFontSize()
	for (var r of list) {
		var el = r.el
		var opening = new el.constructor(0, el.len, el.style)
		opening.x = contentStartX(r.sysIdx + 1) - fs * 0.45
		opening.y = el.y - systemY(r.sysIdx) + systemY(r.sysIdx + 1)
		opening.offsetY = el.offsetY
		drawing.add(opening)
		el.style = 0
	}
}

/**
 * Draw page background rectangles (white pages with drop shadows on gray).
 * Called from quickDraw() before drawing.draw(ctx).
 */
function _drawPageBackgrounds(ctx, pg) {
	var shadowOffset = 4
	var shadowColor = 'rgba(0,0,0,0.25)'

	// Viewport culling — skip pages entirely outside the visible area.
	var zoom = getZoomLevel()
	var scoreElm = document.getElementById('score')
	var viewTop = (scoreElm?.scrollTop || 0) / zoom
	var viewBottom = viewTop + (scoreElm?.clientHeight || 800) / zoom
	var viewLeft = (scoreElm?.scrollLeft || 0) / zoom
	var viewRight = viewLeft + (scoreElm?.clientWidth || 800) / zoom
	var pad = 50  // extra padding to avoid pop-in

	for (var p = 0; p < pg.pageCount; p++) {
		var pos = pg.pagePositions[p]

		if (pos.y + pg.pageHeight < viewTop - pad) continue
		if (pos.y > viewBottom + pad) continue
		if (pos.x + pg.pageWidth < viewLeft - pad) continue
		if (pos.x > viewRight + pad) continue

		// Drop shadow
		ctx.fillStyle = shadowColor
		ctx.fillRect(pos.x + shadowOffset, pos.y + shadowOffset, pg.pageWidth, pg.pageHeight)

		// White page
		ctx.fillStyle = '#ffffff'
		ctx.fillRect(pos.x, pos.y, pg.pageWidth, pg.pageHeight)
	}
}

/**
 * Paint one page of the current page layout onto a new canvas at `scale`
 * device pixels per score pixel (96 DPI), for PDF export.  Unlike the
 * on-screen view nothing outside the window is culled, and playback
 * highlights and print-look effects are left out.
 */
function renderPage(pageIdx, scale) {
	var pg = _pageGeometry
	if (!pg || pageIdx < 0 || pageIdx >= pg.pageCount) return null
	var pos = pg.pagePositions[pageIdx]
	var out = document.createElement('canvas')
	out.width = Math.round(pg.pageWidth * scale)
	out.height = Math.round(pg.pageHeight * scale)
	var ctx = out.getContext('2d')
	ctx.fillStyle = '#ffffff'
	ctx.fillRect(0, 0, out.width, out.height)
	ctx.scale(scale, scale)
	ctx.translate(-pos.x, -pos.y)
	drawing.draw(ctx, { x: pos.x, y: pos.y, width: pg.pageWidth, height: pg.pageHeight })
	return out
}

/**
 * Page layout — renders the score onto fixed-size pages (Letter or A4) with
 * margins, page breaks, and a PDF-viewer appearance.
 *
 * Reuses the wrap-mode horizontal line-breaking algorithm, then assigns
 * systems to pages based on available vertical space.
 */
function scorePageLayout(drawing, data, staves, stavePointers, ctx, canvas) {
	var fs = getFontSize()
	var pageDim = getPageDimensions()
	var margins = getPageMargins()

	var PAGE_W = pageDim.width
	var PAGE_H = pageDim.height
	var contentW = PAGE_W - margins.left - margins.right
	var contentH = PAGE_H - margins.top - margins.bottom

	// Calculate system height (same as wrap mode)
	var firstStaffY = getStaffY(0)
	var lastStaffY = getStaffY(staves.length - 1)
	var systemHeight = (lastStaffY - firstStaffY) + fs
	var interSystemGap = computeInterSystemGap(staves)
	var leftMargin = margins.left

	// --- Draw ending barlines (same as wrap mode) ---
	layoutEndingBarlines(drawing, staves, stavePointers)

	var singleLineWidth = 0
	stavePointers.forEach(cursor => {
		singleLineWidth = Math.max(cursor.staveX, singleLineWidth)
	})

	// --- Horizontal line breaking (reuse wrap mode algorithm) ---
	var boundaries = collectMeasureBoundaries(staves)
	var runningState = collectRunningState(staves)

	// Estimate courtesy width
	var estimatedCourtesyWidth = 0
	if (boundaries.length > 0) {
		for (let si = 0; si < staves.length; si++) {
			var state = runningState[si][0]
			if (!state) continue
			var { totalWidth } = createCourtesyItems(
				state.clef, state.accidentals, state.clefForKey, 0
			)
			estimatedCourtesyWidth = Math.max(estimatedCourtesyWidth, totalWidth)
		}
		estimatedCourtesyWidth += spacerWidth()
	}

	var effectiveContentW = contentW - estimatedCourtesyWidth
	var breakBoundaries = withEndBoundary(boundaries, staves, singleLineWidth)
	var systemBreaks = computeSystemBreaks(breakBoundaries, effectiveContentW, leftMargin)

	// Two-pass refinement: same as wrap mode
	systemBreaks = reflowIfSparse(breakBoundaries, systemBreaks, effectiveContentW, leftMargin, singleLineWidth, staves)

	var breakXs = systemBreaks.map(b => b.x)
	var systemCount = breakXs.length + 1

	// --- Remove single-line stave segments and Path objects ---
	var toRemove = []
	for (const el of drawing.set) {
		if (el instanceof Stave || el instanceof Claire.Path) toRemove.push(el)
	}
	toRemove.forEach(s => drawing.remove(s))

	// --- Per-system courtesy widths ---
	var courtesyWidths = [0]
	for (let sysIdx = 1; sysIdx < systemCount; sysIdx++) {
		var breakBoundaryIdx = systemBreaks[sysIdx - 1].boundaryIndex
		var maxCourtesyWidth = 0
		for (let si = 0; si < staves.length; si++) {
			var state = runningState[si][breakBoundaryIdx]
			if (!state) continue
			var { totalWidth } = createCourtesyItems(
				state.clef, state.accidentals, state.clefForKey, 0
			)
			maxCourtesyWidth = Math.max(maxCourtesyWidth, totalWidth)
		}
		courtesyWidths.push(maxCourtesyWidth + spacerWidth())
	}

	// Staff label indents (see scoreWrapLayout)
	var labelIndents = []
	for (let sysIdx = 0; sysIdx < systemCount; sysIdx++) {
		labelIndents.push(staffLabelIndent(staves, sysIdx === 0, leftMargin))
		courtesyWidths[sysIdx] += labelIndents[sysIdx]
	}

	// --- Per-system natural widths ---
	var systemNaturalWidths = []
	for (let sysIdx = 0; sysIdx < systemCount; sysIdx++) {
		var sysStartX = sysIdx === 0 ? 0 : breakXs[sysIdx - 1]
		var sysEndX = sysIdx < breakXs.length ? breakXs[sysIdx] : singleLineWidth
		systemNaturalWidths.push(sysEndX - sysStartX)
	}

	// Last system: natural width only if it fits (see scoreWrapLayout)
	var lastIdx = systemCount - 1
	var lastFits = systemNaturalWidths[lastIdx] + courtesyWidths[lastIdx] <= contentW

	// --- Collect anchors and build per-system barline maps (same as wrap) ---
	var allAnchors = collectAnchors(staves)
	var systemBarlineMaps = []
	for (let sysIdx = 0; sysIdx < systemCount; sysIdx++) {
		var sysStartX = sysIdx === 0 ? 0 : breakXs[sysIdx - 1]
		var sysEndX = sysIdx < breakXs.length ? breakXs[sysIdx] : singleLineWidth
		var naturalWidth = systemNaturalWidths[sysIdx]
		var courtesyW = courtesyWidths[sysIdx]
		var sysContentW = contentW - courtesyW
		var isLastSystem = sysIdx === lastIdx && lastFits
		var shouldJustify = !isLastSystem
		var extraSpace = shouldJustify ? sysContentW - naturalWidth : 0

		var relBarXs = []
		for (var bi = 0; bi < boundaries.length; bi++) {
			var bx = boundaries[bi].x
			if (bx > sysStartX && bx <= sysEndX) {
				relBarXs.push(bx - sysStartX)
			}
		}

		var relAnchors = allAnchors
			.filter(ax => ax >= sysStartX && ax <= sysEndX)
			.map(ax => ax - sysStartX)

		systemBarlineMaps.push(buildBarlineMap(relBarXs, extraSpace, relAnchors))
	}

	// --- Build per-system spring maps (if spring-rod spacing is active) ---
	var useSpringPage = getSpacingModel() === 'spring'
	var systemSpringMapsPage = []
	if (useSpringPage) {
		for (let sysIdx = 0; sysIdx < systemCount; sysIdx++) {
			var sysStartX = sysIdx === 0 ? 0 : breakXs[sysIdx - 1]
			var sysEndX = sysIdx < breakXs.length ? breakXs[sysIdx] : singleLineWidth
			var courtesyW = courtesyWidths[sysIdx]
			var sysContentW = contentW - courtesyW
			var isLastSystem = sysIdx === lastIdx && lastFits
			var naturalWidth = systemNaturalWidths[sysIdx]
			var shouldJustify = !isLastSystem
			systemSpringMapsPage.push(shouldJustify
				? buildSpringMap(staves, sysStartX, sysEndX, sysContentW)
				: null)
		}
	}

	// --- Assign systems to pages ---
	// Title/author consumes space on page 1
	var fs = getFontSize()
	var titleHeight = 0
	if (data.info?.title) titleHeight += Math.round(fs * 1.07)
	if (data.info?.author || data.info?.lyricist) titleHeight += Math.round(fs * 0.71)
	if (titleHeight > 0) titleHeight += Math.round(fs * 0.54)  // gap after title block

	// Room above each page's first system for its top staff line and any
	// content standing above it (high notes, tempo marks, voltas).
	var topClearance = computeSystemTopClearance(staves)
	var firstTopClearance = computeSystemTopClearance(staves, true)

	// Collapsed staves (Boundary Collapse) leave some systems shorter
	var collapse = computeCollapse(staves, systemBreaks, systemCount, systemHeight)
	var sysHeight = function(k) { return collapse ? collapse[k].height : systemHeight }
	// Gap below each system, sized from its own content (see computeSystemGaps)
	var systemGaps = computeSystemGaps(staves, breakXs, collapse)

	var pages = []        // [{systemStart, systemEnd}]
	var currentPage = 0
	var currentPageY = titleHeight + firstTopClearance  // start after title on page 1
	var pageStart = 0

	for (var sysIdx = 0; sysIdx < systemCount; sysIdx++) {
		var sysH = sysHeight(sysIdx)
		// Would this system fit on the current page?
		if (currentPageY + sysH > contentH && sysIdx > pageStart) {
			// Finish current page
			pages.push({ systemStart: pageStart, systemEnd: sysIdx - 1 })
			currentPage++
			currentPageY = topClearance
			pageStart = sysIdx
		}
		currentPageY += sysH + systemGaps[sysIdx]
	}
	// Last page
	pages.push({ systemStart: pageStart, systemEnd: systemCount - 1 })
	var pageCount = pages.length

	// Height the tallest system needs on a page: the first one under the
	// title, the others from the top margin (see score: a system that
	// doesn't fit runs into the next page)
	var fit = { need: 0, room: contentH }
	for (var fk = 0; fk < systemCount; fk++) {
		fit.need = Math.max(fit.need, (fk === 0 ? titleHeight + firstTopClearance : topClearance) + sysHeight(fk))
	}

	// --- Compute page positions based on page view mode ---
	var interPageGap = 24
	var horizontalPad = 40
	var viewMode = getPageViewMode()

	// Compute {x, y} for each page's top-left corner
	var pagePositions = new Array(pageCount)
	var totalCanvasWidth, totalCanvasHeight

	if (viewMode === 'horizontal') {
		// Left-to-right: all pages in a single horizontal row
		for (var pi = 0; pi < pageCount; pi++) {
			pagePositions[pi] = {
				x: interPageGap + pi * (PAGE_W + interPageGap),
				y: interPageGap,
			}
		}
		totalCanvasWidth = pageCount * (PAGE_W + interPageGap) + interPageGap
		totalCanvasHeight = PAGE_H + interPageGap * 2
	} else if (viewMode === 'two-up') {
		// Side-by-side pairs: 2 pages per row
		var pagesPerRow = 2
		var rowWidth = pagesPerRow * PAGE_W + (pagesPerRow + 1) * interPageGap
		for (var pi = 0; pi < pageCount; pi++) {
			var col = pi % pagesPerRow
			var row = Math.floor(pi / pagesPerRow)
			pagePositions[pi] = {
				x: interPageGap + col * (PAGE_W + interPageGap),
				y: interPageGap + row * (PAGE_H + interPageGap),
			}
		}
		totalCanvasWidth = rowWidth
		var rowCount = Math.ceil(pageCount / pagesPerRow)
		totalCanvasHeight = rowCount * (PAGE_H + interPageGap) + interPageGap
	} else if (viewMode === 'single-page') {
		// Single-page: only one page visible at a time.
		// Layout all pages at the same position (they'll be shown one at a
		// time via clipping in quickDraw). Canvas sized for one page.
		for (var pi = 0; pi < pageCount; pi++) {
			pagePositions[pi] = {
				x: horizontalPad,
				y: interPageGap + pi * (PAGE_H + interPageGap),
			}
		}
		totalCanvasWidth = PAGE_W + horizontalPad * 2
		// Size for all pages so internal layout is consistent, but the
		// viewport will be constrained to one page in quickDraw/scrolling.
		totalCanvasHeight = pageCount * (PAGE_H + interPageGap) + interPageGap
	} else {
		// 'vertical' (default): pages stacked vertically with free scrolling
		for (var pi = 0; pi < pageCount; pi++) {
			pagePositions[pi] = {
				x: horizontalPad,
				y: interPageGap + pi * (PAGE_H + interPageGap),
			}
		}
		totalCanvasWidth = PAGE_W + horizontalPad * 2
		totalCanvasHeight = pageCount * (PAGE_H + interPageGap) + interPageGap
	}

	// --- Compute per-system absolute position ---
	// systemXOffsets[i] = the X offset to add to all elements in system i
	// (relative to the default horizontalPad assumption)
	var systemYOffsets = new Array(systemCount)
	var systemXOffsets = new Array(systemCount)
	for (var pi = 0; pi < pageCount; pi++) {
		var page = pages[pi]
		var pos = pagePositions[pi]
		var pageContentY = pos.y + margins.top
		// localY tracks the top line of each system's first staff;
		// systemYOffsets holds that staff's bottom line (one staff height lower).
		var localY = (pi === 0) ? titleHeight + firstTopClearance : topClearance

		for (var si = page.systemStart; si <= page.systemEnd; si++) {
			systemYOffsets[si] = pageContentY + localY + fs
			// X offset: difference between this page's x and the default horizontalPad
			systemXOffsets[si] = pos.x - horizontalPad
			localY += sysHeight(si) + systemGaps[si]
		}
	}

	var spanContinuationsP = []
	var openRepeatsP = []

	// --- Reflow drawing elements ---
	for (const el of drawing.set) {
		if (el.x == null || el.y == null) continue

		let sysIdx = 0
		for (let i = 0; i < breakXs.length; i++) {
			if (el.x > breakXs[i]) sysIdx = i + 1
			else break
		}

		openRepeatAtBreak(el, sysIdx, breakXs, openRepeatsP)

		var systemStartX = sysIdx === 0 ? 0 : breakXs[sysIdx - 1]
		var relX = el.x - systemStartX
		var courtesyW = courtesyWidths[sysIdx]
		var barlineMap = systemBarlineMaps[sysIdx]
		var xPageShift = systemXOffsets[sysIdx]

		// Choose justification function: spring-rod or legacy anchor-gap
		var springMapP = useSpringPage ? systemSpringMapsPage[sysIdx] : null
		var justifyP = springMapP
			? function(rx) { return springJustifyX(rx, springMapP) }
			: function(rx) { return computeJustifyX(rx, barlineMap) }

		// X justification
		if (el.startX != null && el.endX != null) {
			var origStartAbsX = el.x + el.startX
			var origEndAbsX = el.x + el.endX
			var relStart = origStartAbsX - systemStartX
			var relEnd = origEndAbsX - systemStartX
			var relOrigin = el.x - systemStartX

			var justOrigin = justifyP(relOrigin) + leftMargin + courtesyW + horizontalPad + xPageShift
			var justStart = justifyP(relStart) + leftMargin + courtesyW + horizontalPad + xPageShift
			var justEnd = justifyP(relEnd) + leftMargin + courtesyW + horizontalPad + xPageShift

			el.x = justOrigin
			el.startX = justStart - justOrigin
			el.endX = justEnd - justOrigin
		} else if (el.endx != null && el.width != null) {
			var origEndAbsX = el.x + el.width
			el.x = justifyP(relX) + leftMargin + courtesyW + horizontalPad + xPageShift

			// End point in its own system (see scoreWrapLayout)
			var endSysIdx = sysIdx
			while (endSysIdx < breakXs.length && origEndAbsX > breakXs[endSysIdx]) endSysIdx++
			var endStartX = endSysIdx === 0 ? 0 : breakXs[endSysIdx - 1]
			var endSpring = useSpringPage ? systemSpringMapsPage[endSysIdx] : null
			var relEnd = origEndAbsX - endStartX
			var justEnd = (endSpring ? springJustifyX(relEnd, endSpring) : computeJustifyX(relEnd, systemBarlineMaps[endSysIdx])) +
				leftMargin + courtesyWidths[endSysIdx] + horizontalPad + systemXOffsets[endSysIdx]
			el.width = justEnd - el.x
			el.endx = justEnd
			el._endYShift = systemYOffsets[endSysIdx] - systemYOffsets[sysIdx]
			if (collapse && el._staff != null) el._endYShift += collapse[endSysIdx].dy[el._staff] - collapse[sysIdx].dy[el._staff]
			// Store system index for cross-system tie/slur detection
			el._sysIdx = sysIdx
		} else if (el.spanWidth != null) {
			// Spanners: justify the end point, clipped to the system (see scoreWrapLayout)
			var spanOrigXP = el.x, spanOrigEndP = el.x + el.spanWidth
			var spanSysEndP = sysIdx < breakXs.length ? breakXs[sysIdx] : Infinity
			var spanEndP = Math.min(spanOrigEndP, spanSysEndP)
			el.x = justifyP(relX) + leftMargin + courtesyW + horizontalPad + xPageShift
			var spanWP = Math.max(fs * 0.5, justifyP(spanEndP - systemStartX) + leftMargin + courtesyW + horizontalPad + xPageShift - el.x)
			el.spanWidth = el.width = spanWP
			if (spanOrigEndP > spanSysEndP && el instanceof Hairpin) {
				spanContinuationsP.push({ el: el, sysIdx: sysIdx, origX: spanOrigXP, origEnd: spanOrigEndP })
			}
		} else {
			el.x = justifyP(relX) + leftMargin + courtesyW + horizontalPad + xPageShift
		}

		// Y: offset from single-line staff Y to absolute page position
		var yShift = systemYOffsets[sysIdx] - firstStaffY + applyCollapse(el, collapse, sysIdx, staves)
		el.y = el.y + yShift

		if (el.endy != null) {
			el.endy = el.endy + yShift + (el._endYShift || 0)
		}
	}

	addHairpinContinuations(drawing, spanContinuationsP, breakXs, function(k, relX) {
		var sm = useSpringPage ? systemSpringMapsPage[k] : null
		return (sm ? springJustifyX(relX, sm) : computeJustifyX(relX, systemBarlineMaps[k])) +
			leftMargin + courtesyWidths[k] + horizontalPad + systemXOffsets[k]
	}, function(k) { return systemYOffsets[k] })
	moveOpenRepeats(drawing, openRepeatsP, function(k) {
		return leftMargin + courtesyWidths[k] + horizontalPad + systemXOffsets[k]
	}, function(k) { return systemYOffsets[k] })

	// --- Draw per-system stave lines, brackets, braces, labels, courtesy items ---
	for (let sysIdx = 0; sysIdx < systemCount; sysIdx++) {
		var naturalWidth = systemNaturalWidths[sysIdx]
		var isLastSystem = sysIdx === lastIdx && lastFits
		var courtesyW = courtesyWidths[sysIdx]
		var justifiedWidth = isLastSystem
			? naturalWidth + courtesyW : contentW
		var yOffset = systemYOffsets[sysIdx] - firstStaffY
		var xBase = leftMargin + horizontalPad + systemXOffsets[sysIdx] + labelIndents[sysIdx]

		currentSysCollapse = collapse ? collapse[sysIdx] : null
		for (var si = 0; si < staves.length; si++) {
			if (!staffShownInSystem(si) && !getShowHiddenItems()) continue
			var staveEl = new Stave(justifiedWidth - labelIndents[sysIdx])
			staveEl.hidden = !!staves[si].hidden || !staffShownInSystem(si)
			staveEl.moveTo(xBase, systemStaffY(si) + yOffset)
			drawing.add(staveEl)
		}

		// Courtesy clef + key signature
		if (sysIdx > 0) {
			var breakBoundaryIdx = systemBreaks[sysIdx - 1].boundaryIndex
			for (var si = 0; si < staves.length; si++) {
				var state = runningState[si][breakBoundaryIdx]
				if (!state || (!staffShownInSystem(si) && !getShowHiddenItems())) continue
				var { elements } = createCourtesyItems(
					state.clef, state.accidentals, state.clefForKey,
					systemStaffY(si) + yOffset
				)
				for (var cei = 0; cei < elements.length; cei++) {
					elements[cei].x += xBase
					elements[cei].hidden = !!staves[si].hidden || !staffShownInSystem(si)
					drawing.add(elements[cei])
				}
			}
		}

		drawBracketsAndBraces(drawing, staves, yOffset, xBase)
		drawStaffLabels(drawing, staves, yOffset, xBase, sysIdx === 0)

		// Draw bar number at system start
		var firstMeasureP = sysIdx === 0 ? 1 : boundaries[systemBreaks[sysIdx - 1].boundaryIndex].measure
		drawBarNumbers(drawing, staves, yOffset, xBase, firstMeasureP)
	}
	currentSysCollapse = null

	// --- Title and author on page 1 ---
	var page1Pos = pagePositions[0]
	var page1TopY = page1Pos.y + margins.top
	var titleCenterX = page1Pos.x + PAGE_W / 2
	var titleFs = getFontSize()
	addTitleBlock(drawing, data.info || {}, page1Pos.x + margins.left, page1Pos.x + PAGE_W - margins.right,
		page1TopY + Math.round(titleFs * 0.36), page1TopY + Math.round(titleFs * 1.07))

	// --- Footer ---
	var { copyright1, copyright2 } = data.info || {}

	// In page mode, render copyright on the canvas at the bottom of page 1
	// instead of in the DOM footer (which is used for scroll/wrap modes).
	var copyrightText = [copyright1, copyright2].filter(Boolean).join(' \u2014 ')
	if (copyrightText) {
		var copyrightDraw = new Claire.Text(copyrightText, 0, {
			font: Math.round(titleFs * 0.32) + 'px ' + getMusicTextFamily(),
			textAlign: 'center',
		})
		// Position in the bottom margin of page 1, above the page number
		copyrightDraw.moveTo(titleCenterX, page1Pos.y + PAGE_H - margins.bottom * 0.55)
		drawing.add(copyrightDraw)
	}

	// --- Page numbers ---
	var pageNumFont = Math.round(titleFs * 0.36) + 'px ' + getMusicTextFamily()
	for (var pi = 0; pi < pageCount; pi++) {
		var pos = pagePositions[pi]
		var pageNumDraw = new Claire.Text(String(pi + 1), 0, {
			font: pageNumFont,
			textAlign: 'center',
		})
		// Position at bottom center of each page, in the margin area
		pageNumDraw.moveTo(pos.x + PAGE_W / 2, pos.y + PAGE_H - margins.bottom * 0.3)
		drawing.add(pageNumDraw)
	}

	// Clear DOM footer in page mode (content is on the canvas)
	var footerEl = document.getElementById('footer')
	if (footerEl) footerEl.innerText = ''

	// --- Store page geometry for quickDraw background rendering ---
	_pageGeometry = {
		pageCount,
		pageWidth: PAGE_W,
		pageHeight: PAGE_H,
		interPageGap,
		horizontalPad,
		pagePositions,
	}
	// Expose for single-page navigation in main.js
	window._pageGeometry = _pageGeometry

	// Build system geometry for playback cursor spanning
	_systemGeometry = []
	for (var gi = 0; gi < systemCount; gi++) {
		var sysNatWidthP = systemNaturalWidths[gi]
		var sysCourtWP = courtesyWidths[gi]
		var isLastSysP = gi === lastIdx && lastFits
		var sysJustWP = isLastSysP ? sysNatWidthP + sysCourtWP : contentW
		var sysXBase = leftMargin + horizontalPad + systemXOffsets[gi] + labelIndents[gi]
		// After reflow, first staff bottom line is at systemYOffsets[gi]
		_systemGeometry.push({
			topY: systemYOffsets[gi] - fs,
			bottomY: systemYOffsets[gi] - fs + sysHeight(gi),
			startX: sysXBase,
			endX: sysXBase - labelIndents[gi] + sysJustWP,
		})
	}

	// Build measure geometry from barline positions
	centerMeasureRests(staves)
	_measureGeometry = buildMeasureGeometry(staves)

	// --- Canvas sizing ---
	maxCanvasWidth = totalCanvasWidth
	maxCanvasHeight = totalCanvasHeight

	// Split ties/slurs that cross system breaks into partial arcs
	splitCrossSystemTies(drawing, systemHeight, interSystemGap)

	sizeSpacerAndRender(canvas, maxCanvasWidth, maxCanvasHeight)
	return fit
}

/**
 * Staff groups drawn at the start of a system, over the staves shown in it:
 * braces (one instrument on several staves) and brackets (instrument
 * families), as { type, first, last } staff indexes. Both run from a staff
 * linked "with next" to the first staff that isn't — as the NWC viewer
 * draws binary Orchestral staves too (albadagio's strings bracket reaches
 * the organ below them) — and need two positions.
 */
function systemStaffGroups(staves) {
	var groups = []
	function chains(type, isMember, linksToNext) {
		for (var si = 0; si < staves.length; si++) {
			if (!isMember(si)) continue
			var end = si
			while (end < staves.length - 1 && linksToNext(end)) end++
			var shown = []
			for (var k = si; k <= end; k++) if (staffShownInSystem(k)) shown.push(k)
			// layered staves share a position
			var positions = new Set(shown.map(systemStaffY)).size
			if (positions >= 2) groups.push({ type: type, first: shown[0], last: shown[shown.length - 1] })
			si = end
		}
	}
	chains('brace', function(i) { return staves[i].braceWithNext }, function(i) { return staves[i].braceWithNext })
	chains('bracket', function(i) { return staves[i].bracketWithNext }, function(i) { return staves[i].bracketWithNext })
	return groups
}

// Bracket thickness and gaps, in staff spaces (SMuFL engravingDefaults:
// bracketThickness 0.5)
var BRACKET_THICKNESS = 0.5
var BRACKET_GAP = 0.25 // from the system barline or the brace it encloses

/**
 * Where the braces and brackets of a system go, left of the system barline
 * at sysBarX: braces sit against it, a bracket just outside it or outside
 * the braces of staves it encloses.
 * Returns { braces: [{ topY, tipX, xScale, yScale, bbox, path, left }],
 *           brackets: [{ left, right, topY, botY }] }.
 */
function staffGroupLayout(staves, yOffset, sysBarX) {
	var fs = getFontSize()
	var sp = fs / 4
	var staffTop = function(si) { return systemStaffY(si) + yOffset - fs }
	var staffBottom = function(si) { return systemStaffY(si) + yOffset }
	var groups = systemStaffGroups(staves)
	var braces = [], brackets = []

	// Braces: the SMuFL brace glyph scaled to the group's height
	var path = glyphPathGet(getCode('brace'), fs * 4)
	var bbox = path.getBoundingBox()
	groups.forEach(function(g) {
		if (g.type !== 'brace' || bbox.y2 <= bbox.y1) return
		var topY = staffTop(g.first), botY = staffBottom(g.last)
		var yScale = (botY - topY) / (bbox.y2 - bbox.y1)
		// keep X proportional but cap it, so tall braces don't get too wide
		var xScale = Math.min(yScale, 1.5)
		var tipX = sysBarX - bbox.x2 * xScale - fs * 0.075  // 0.3 staff-spaces
		braces.push({ first: g.first, last: g.last, topY: topY, tipX: tipX, xScale: xScale, yScale: yScale,
			bbox: bbox, path: path, left: tipX + bbox.x1 * xScale })
	})

	// Brackets: a thick bar ending in the font's curved bracket ends
	groups.forEach(function(g) {
		if (g.type !== 'bracket') return
		var right = sysBarX - BRACKET_GAP * sp
		braces.forEach(function(b) {
			if (b.last >= g.first && b.first <= g.last) right = Math.min(right, b.left - BRACKET_GAP * sp)
		})
		brackets.push({ left: right - BRACKET_THICKNESS * sp, right: right, topY: staffTop(g.first), botY: staffBottom(g.last) })
	})
	return { braces: braces, brackets: brackets }
}

/** How far the braces and brackets reach left of the system barline (px). */
function staffGroupsWidth(staves) {
	var layout = staffGroupLayout(staves, 0, 0)
	return Math.max(0, ...layout.braces.map(function(b) { return -b.left }), ...layout.brackets.map(function(b) { return -b.left }))
}

/**
 * Draw the system barline, braces and brackets at the start of a system.
 * Braces sit against the system barline; a bracket goes just outside it, or
 * outside the braces of staves it encloses. Brackets are a thick bar with the
 * font's bracketTop / bracketBottom ends (as Verovio and LilyPond draw them).
 * Used once per system in wrap/page mode, once in scroll mode.
 */
function drawBracketsAndBraces(drawing, staves, yOffset, leftMarginOverride) {
	var fs = getFontSize()
	var sysBarX = leftMarginOverride !== undefined ? leftMarginOverride : fs * 0.9
	var staffBottom = function(si) { return systemStaffY(si) + yOffset }

	// System barline: from the top of the first shown staff to the bottom
	// of the last, for 2+ positions
	var shownYs = []
	for (var vi = 0; vi < staves.length; vi++) {
		if (!staffShownInSystem(vi)) continue
		var vy = staffBottom(vi)
		if (shownYs[shownYs.length - 1] !== vy) shownYs.push(vy)
	}
	if (shownYs.length > 1) {
		let sysTopY = shownYs[0] - fs, sysBotY = shownYs[shownYs.length - 1], sysLw = fs / 14
		drawing.add(new Claire.Path(function(ctx) {
			ctx.beginPath()
			ctx.lineWidth = sysLw
			ctx.moveTo(sysBarX, sysTopY)
			ctx.lineTo(sysBarX, sysBotY)
			ctx.stroke()
		}))
	}

	var layout = staffGroupLayout(staves, yOffset, sysBarX)
	layout.braces.forEach(function(b) {
		drawing.add(new Claire.Path(function(ctx) {
			ctx.save()
			ctx.translate(b.tipX, b.topY - b.bbox.y1 * b.yScale)
			ctx.scale(b.xScale, b.yScale)
			ctx.fillStyle = '#000'
			b.path.fill = '#000'
			b.path.draw(ctx)
			ctx.restore()
		}))
	})

	var topPath = glyphPathGet(getCode('bracketTop'), fs)
	var bottomPath = glyphPathGet(getCode('bracketBottom'), fs)
	var topBox = topPath.getBoundingBox(), bottomBox = bottomPath.getBoundingBox()
	layout.brackets.forEach(function(g) {
		let left = g.left, right = g.right, topY = g.topY, botY = g.botY
		drawing.add(new Claire.Path(function(ctx) {
			ctx.save()
			ctx.fillStyle = '#000'
			ctx.fillRect(left, topY, right - left, botY - topY)
			// ends: the glyphs' left edge on the bar's left edge, their
			// origin at the bar's end
			ctx.translate(left - topBox.x1, topY)
			topPath.fill = '#000'
			topPath.draw(ctx)
			ctx.translate(topBox.x1 - bottomBox.x1, botY - topY)
			bottomPath.fill = '#000'
			bottomPath.draw(ctx)
			ctx.restore()
		}))
	})
}

var LABEL_GAP_SCALE = 1.0  // label right edge to system barline, at least

/** Gap from staff labels to the system barline: clear of its braces and brackets. */
function labelGap(staves) {
	var fs = getFontSize()
	return Math.max(fs * LABEL_GAP_SCALE, staffGroupsWidth(staves) + fs * 0.3)
}

function staffLabelFont() {
	return Math.round(getFontSize() * 0.5) + 'px ' + getMusicTextFamily()
}

/**
 * Label text per staff for one system ('' = none). The first system shows
 * full labels; later systems show abbreviations (nwctxt LabelAbbr) unless
 * the file asks for full labels on all systems. Layered staves share one.
 */
function staffLabelsForSystem(staves, isFirstSystem) {
	var mode = currentStaffLabelMode
	var full = isFirstSystem || mode === 'All Systems'
	return staves.map(function(st, i) {
		if (mode === 'None') return ''
		if (i > 0 && getStaffY(i) === getStaffY(i - 1)) return ''
		// Blank labels (names of only spaces) take no room
		return ((full ? st.staff_label : st.staff_label_abbr) || '').trim()
	})
}

function measureStaffLabels(labels) {
	var ctx = window.ctx
	if (!ctx) return 0
	ctx.save()
	ctx.font = staffLabelFont()
	var maxW = 0
	for (var i = 0; i < labels.length; i++) {
		if (labels[i]) maxW = Math.max(maxW, ctx.measureText(labels[i]).width)
	}
	ctx.restore()
	return maxW
}

/**
 * Extra left indent a system needs so its labels fit before the bracket,
 * given the left margin already available.
 */
function staffLabelIndent(staves, isFirstSystem, availableLeft) {
	var maxW = measureStaffLabels(staffLabelsForSystem(staves, isFirstSystem))
	if (!maxW) return 0
	var fs = getFontSize()
	return Math.max(0, Math.ceil(maxW + labelGap(staves) + fs * 0.2 - availableLeft))
}

/**
 * Draw staff labels right-aligned to the left of each visible stave.
 * systemLeftX is the system barline X; layouts indent it via
 * staffLabelIndent() so labels fit. Without an indent (scroll mode), labels
 * that would run off the left edge are skipped.
 */
function drawStaffLabels(drawing, staves, yOffset, systemLeftX, isFirstSystem) {
	var fs = getFontSize()
	var sysLeft = systemLeftX !== undefined ? systemLeftX : fs * 0.9
	var rightX = sysLeft - labelGap(staves)
	var labels = staffLabelsForSystem(staves, isFirstSystem !== false)
	var ctx = window.ctx
	for (var li = 0; li < staves.length; li++) {
		var label = labels[li]
		var collapsedHere = !staffShownInSystem(li)
		if (!label || (collapsedHere && !getShowHiddenItems())) continue
		if (ctx && systemLeftX === undefined) {
			ctx.save()
			ctx.font = staffLabelFont()
			var w = ctx.measureText(label).width
			ctx.restore()
			if (w > rightX) continue
		}
		// Staff spans getStaffY - fs (top line) to getStaffY (bottom line);
		// put the text baseline a little below the middle line.
		var labelY = systemStaffY(li) + yOffset - fs * 0.5 + fs * 0.17
		var labelDraw = new Claire.Text(label, 0, {
			font: staffLabelFont(),
			textAlign: 'right',
		})
		labelDraw.moveTo(rightX, labelY)
		labelDraw.hidden = !!staves[li].hidden || collapsedHere
		drawing.add(labelDraw)
	}
}

/**
 * Draw bar/measure numbers above the first staff.
 * In multi-system modes, draws the first measure number of each system.
 * In scroll mode, draws a number above every barline.
 *
 * @param {Drawing} drawing
 * @param {Array} staves
 * @param {number} yOffset - Y shift for this system
 * @param {number} leftMarginX - X position for the system start number
 * @param {number} firstMeasureNum - 1-based measure number of the first bar in this system
 * @param {string} [mode] - 'scroll' for every-bar numbers, otherwise system-start only
 */
function drawBarNumbers(drawing, staves, yOffset, leftMarginX, firstMeasureNum, mode) {
	var fs = getFontSize()
	var topSi = 0
	while (topSi < staves.length - 1 && !staffShownInSystem(topSi)) topSi++
	var numY = systemStaffY(topSi) + yOffset - fs * 1.1  // above the top staff
	var numFont = Math.round(fs * 0.36) + 'px ' + getMusicTextFamily()

	// Always draw the first measure number at the system start
	if (firstMeasureNum > 1) {
		var numDraw = new Claire.Text(String(firstMeasureNum), 0, {
			font: numFont,
			textAlign: 'left',
		})
		numDraw.moveTo(leftMarginX, numY)
		drawing.add(numDraw)
	}

	// In scroll mode, also draw numbers above every barline
	if (mode === 'scroll') {
		var tokens = staves[0]?.tokens || []
		// Find the last note/rest/chord — barlines after it are closing
		// barlines (e.g. SectionClose) that don't start a new measure.
		var lastNoteIdx = -1
		for (var li = tokens.length - 1; li >= 0; li--) {
			var lt = tokens[li].type
			if (lt === 'Note' || lt === 'Rest' || lt === 'Chord' || lt === 'RestChord') {
				lastNoteIdx = li
				break
			}
		}
		var counter = measureCounter()
		for (var i = 0; i < tokens.length; i++) {
			var tok = tokens[i]
			if (i > lastNoteIdx) break  // trailing barline — no new measure
			if (!counter(tok) || !tok.drawingBarline) continue
			var bx = tok.drawingBarline.x
			var barNumDraw = new Claire.Text(String(counter.measure), 0, {
				font: numFont,
				textAlign: 'center',
			})
			barNumDraw.moveTo(bx, numY)
			drawing.add(barNumDraw)
		}
	}
}

/**
 * Draw title and author centered above the score.
 */
/**
 * Title block as NWC prints it: title centered (PageTitleText style), author
 * right-aligned and lyricist left-aligned on the line below (PageText).
 * titleY/creditY are baselines.
 */
function addTitleBlock(drawing, info, left, right, titleY, creditY) {
	_titleFields = []
	var add = function(field, x, y, align, font) {
		var text = info[field] || ''
		// Record every field, empty ones too, so they can be edited in place
		_titleFields.push({ field: field, text: text, x: x, y: y, align: align, font: font })
		if (!text) return
		var t = new Claire.Text(text, 0, { font: font, textAlign: align })
		t.moveTo(x, y)
		t.isTitleBlock = true  // the 3D view draws its own title
		drawing.add(t)
	}
	add('title', (left + right) / 2, titleY, 'center', textFontCss(3))
	// Subtitle (e.g. From "5 centimeters per second") sits centred just below
	// the title. Only rendered when present, so title-less scores are unchanged.
	if (info.subtitle) {
		var subY = titleY + (creditY - titleY) * 0.9
		add('subtitle', (left + right) / 2, subY, 'center', Math.round(getFontSize() * 0.55) + 'px ' + getMusicTextFamily())
	}
	add('author', right, creditY, 'right', textFontCss(4))
	add('lyricist', left, creditY, 'left', textFontCss(4))
}

// Title block fields of the last layout: { field, text, x, y (baseline),
// align, font } in score space.  Read by the click-to-edit title editor.
var _titleFields = []

function getTitleFields() {
	return _titleFields
}

function drawTitleAndAuthor(drawing, data, canvasWidth) {
	var { copyright1, copyright2 } = data.info || {}
	var fs = getFontSize()
	addTitleBlock(drawing, data.info || {}, fs * 0.9, canvasWidth - fs * 0.5,
		Math.round(fs * 1.43), Math.round(fs * 2.14))
	var footerEl = document.getElementById('footer')
	if (footerEl) footerEl.innerText = (copyright1 || '') + '\n' + (copyright2 || '')
}

/**
 * Size the invisible_canvas spacer and trigger the initial render.
 */
function sizeSpacerAndRender(canvas, canvasWidth, canvasHeight) {
	var invisible_canvas = document.getElementById('invisible_canvas')
	var scoreElm = document.getElementById('score')
	var zoom = getZoomLevel()
	invisible_canvas.style.width = `${canvasWidth * zoom}px`
	invisible_canvas.style.height = `${Math.max(
		canvasHeight * zoom,
		scoreElm.clientHeight
	)}px`

	if (canvas) {
		resizeToFit()
	}

	quickDraw(null, -(scoreElm?.scrollLeft || 0), -(scoreElm?.scrollTop || 0))
}

// Scroll-mode indent (px) that makes room for staff labels; set by score()
var scrollLabelIndent = 0

// Computed Y positions for each stave, respecting WithNextStaff flags.
// Built once per score() call; consumed by getStaffY().
var staffYMap = []
var currentExtents = [] // per-staff content extents from computeStaffExtents()
var currentStaffLabelMode = ''
var currentTextFonts = [] // file font table (NWC style order), see textFontCss()
var currentStaffSizePt = 16 // file staff height in points; text sizes are relative to it // nwctxt PgSetup StaffLabels: None | First System | Top Systems | All Systems
var currentStaves = [] // reference to current staves array for handleToken
var currentAllowLayering = true // file-level allowLayering flag

/**
 * Estimate per-staff content extents from token data (before full layout).
 * Returns an array of { minPos, maxPos } in NWC staff position units
 * (0 = bottom line, 8 = top line; negative = below staff, >8 = above staff).
 *
 * Estimates stem length as ~7 half-spaces from the notehead (one octave).
 * Accounts for dynamics below and tempo/flow marks above.
 */
/**
 * Vertical extent of one token in drawing-frame staff positions (bottom line
 * 0, top line 8), or null when it takes no vertical room. Used by the staff
 * extents and the per-system gap computation.
 */
var EXTENT_MARK_DEFAULTS = { Text: 11, Tempo: 11, PerformanceStyle: 9, Dynamic: -13, DynamicVariance: -13, TempoVariance: 11, Flow: 11 }
function tokenExtent(tok) {
	if (tok.Visibility === 'Never' || isOffStaffRest(tok)) return null
	if (tok.type === 'Note' || tok.type === 'Rest' || (tok.type === 'Chord' && tok.notes)) {
		var positions = tok.notes ? tok.notes.map(function(n) { return (n.position || 0) + 4 }) : [(tok.position || 0) + 4]
		var lo = Math.min.apply(null, positions) - 1, hi = Math.max.apply(null, positions) + 1
		// Stem tip ~7 half-spaces from the notehead on the stem side
		if (tok.type !== 'Rest' && tok.duration > 1) {
			var stemUp = tok.stem === 1 || (tok.stem !== 2 && (4 - (lo + 1)) >= ((hi - 1) - 4))
			if (stemUp) hi = Math.max(hi, hi - 1 + 7)
			else lo = Math.min(lo, lo + 1 - 7)
		}
		return { lo: lo, hi: hi, note: true }
	}
	if (tok.type in EXTENT_MARK_DEFAULTS) {
		var base = (tok.position !== undefined ? tok.position : EXTENT_MARK_DEFAULTS[tok.type]) + 4
		return { lo: base - 1, hi: base + 3.5 }
	}
	if (tok.type === 'Ending') return { lo: 8, hi: 16 }
	return null
}

/**
 * Gap below each system: from the bottom line of its last staff group to the
 * top line of the next system's first group, sized from the content of
 * those two systems only (lyrics, low notes, text blocks below; tempo,
 * voltas, high notes above). gaps[last] is the room below the final system.
 * Uses single-line X positions, so call before reflow.
 */
function computeSystemGaps(staves, breakXs, collapse) {
	var fs = getFontSize()
	var hs = fs / 8
	var n = breakXs.length + 1
	var below = new Array(n).fill(0)  // lowest position under the last group
	var above = new Array(n).fill(8)  // highest position over the first group
	var sysOf = function(x) {
		var k = 0
		while (k < breakXs.length && x > breakXs[k]) k++
		return k
	}
	// The top and bottom staff positions shown in each system: with
	// collapsed staves (computeCollapse) a system's first shown staff may
	// not be the score's first, and its high notes then set the gap above
	var firstYs = [], lastYs = []
	for (var k = 0; k < n; k++) {
		var top = Infinity, bottom = -Infinity
		for (var si = 0; si < staves.length; si++) {
			if (collapse && collapse[k] && collapse[k].hidden[si]) continue
			top = Math.min(top, getStaffY(si))
			bottom = Math.max(bottom, getStaffY(si))
		}
		firstYs.push(top)
		lastYs.push(bottom)
	}
	for (var si = 0; si < staves.length; si++) {
		var y = getStaffY(si)
		if (!firstYs.some(function(fy) { return fy === y }) && !lastYs.some(function(ly) { return ly === y })) continue
		var lyricLines = lyricLineCount(staves[si])
		var lyricLo = lyricLines ? -13 - Math.ceil((lyricLines - 1) * lyricLineHeight() / hs) : 0
		var lastX = 0
		for (var tok of staves[si].tokens || []) {
			var d = tok.drawingNoteHead || tok.drawingAnnotation || tok.drawingDynamic || tok.drawingHairpin || tok.drawingBarline
			if (d && d.x != null) lastX = d.x
			var e = tokenExtent(tok)
			if (!e) continue
			var k = sysOf(lastX)
			var inFirst = firstYs[k] === y, inLast = lastYs[k] === y
			if (inLast) {
				below[k] = Math.min(below[k], e.lo)
				if (lyricLo && (tok.texts || tok.text)) below[k] = Math.min(below[k], lyricLo)
			}
			if (inFirst) above[k] = Math.max(above[k], e.hi)
		}
	}
	var gaps = []
	for (var k = 0; k < n; k++) {
		var nextAbove = k + 1 < n ? above[k + 1] - 8 : 0
		gaps.push(Math.max(fs * 1.5, (-below[k] + nextAbove) * hs + fs * 0.6))
	}
	return gaps
}

function computeStaffExtents(staves) {
	// Units are the drawing code's staff positions: bottom line 0, top line 8
	// (a note at NWC position p is drawn at p + 4).
	var TEXT_ASCENT = 3.5, TEXT_DESCENT = 1  // half-spaces around a text baseline
	var markDefaults = { Text: 11, Tempo: 11, PerformanceStyle: 9, Dynamic: -13, DynamicVariance: -13, TempoVariance: 11, Flow: 11 }
	var extents = []
	for (var si = 0; si < staves.length; si++) {
		var minPos = 0   // bottom staff line
		var maxPos = 8   // top staff line
		// Marks before the first note (opening tempo, title-like text) only
		// affect the space under the title, not every system break.
		var headMax = 8
		var seenNote = false
		var tokens = staves[si].tokens || []

		for (var ti = 0; ti < tokens.length; ti++) {
			var tok = tokens[ti]
			if (tok.Visibility === 'Never' || isOffStaffRest(tok)) continue

			if (tok.type === 'Note' || tok.type === 'Rest' || (tok.type === 'Chord' && tok.notes)) {
				var positions = tok.notes ? tok.notes.map(function(n) { return (n.position || 0) + 4 }) : [(tok.position || 0) + 4]
				var lo = Math.min.apply(null, positions), hi = Math.max.apply(null, positions)
				minPos = Math.min(minPos, lo - 1)
				maxPos = Math.max(maxPos, hi + 1)
				// Stem tip ~7 half-spaces from the notehead on the stem side
				if (tok.type !== 'Rest' && tok.duration > 1) {
					var stemUp = tok.stem === 1 || (tok.stem !== 2 && (4 - lo) >= (hi - 4))
					if (stemUp) maxPos = Math.max(maxPos, hi + 7)
					else minPos = Math.min(minPos, lo - 7)
				}
				seenNote = true
				continue
			}

			if (tok.type in markDefaults) {
				var basePos = (tok.position !== undefined ? tok.position : markDefaults[tok.type]) + 4
				if (seenNote) maxPos = Math.max(maxPos, basePos + TEXT_ASCENT)
				else headMax = Math.max(headMax, basePos + TEXT_ASCENT)
				minPos = Math.min(minPos, basePos - TEXT_DESCENT)
			}
			if (tok.type === 'Ending') {
				maxPos = Math.max(maxPos, 16)
			}
		}

		// Account for lyrics below the staff (if present). Under the bottom
		// staff they sit at a fixed 1.5 * fontSize (12 half-spaces) below the
		// bottom line; allow one more half-space for descenders.
		var lyricLines = lyricLineCount(staves[si])
		if (lyricLines > 0) {
			var extraLines = (lyricLines - 1) * lyricLineHeight() / (getFontSize() / 8)
			minPos = Math.min(minPos, -13 - Math.ceil(extraLines))
		}

		extents.push({ minPos: minPos, maxPos: maxPos, headMax: Math.max(headMax, maxPos) })
	}
	return extents
}

function buildStaffYMap(staves, allowLayering, extents, titleBottom) {
	var fs = getFontSize()
	var halfSpace = fs / 8  // 1 NWC staff position = half a space = fontSize/8 px
	// First staff's bottom line: at least 4 fs down, and low enough that content
	// above its top line (tempo, text, high notes) clears the title block.
	// A staff that opens with a Collapse boundary is hidden in the first
	// system (computeCollapse), so the staves under it stand at the top
	// there and their content sets the clearance too.
	var above = 0
	if (extents) {
		for (var ei = 0; ei < staves.length && ei < extents.length; ei++) {
			above = Math.max(above, (extents[ei].headMax || extents[ei].maxPos) - 8)
			if (!(staves[ei].layerWithNext && allowLayering !== false) && !opensCollapsed(staves[ei])) break
		}
	}
	var initialOffset = Math.max(fs * 4, (titleBottom || 0) + fs * 0.3 + above * halfSpace + fs)
	var layerSpacing = 0               // layered staves overlap completely
	var padding = fs * 0.6             // minimum clearance between content extents

	staffYMap = []
	var y = initialOffset
	for (var i = 0; i < staves.length; i++) {
		staffYMap[i] = y
		if (i >= staves.length - 1) continue
		var stave = staves[i]
		var nextStave = staves[i + 1]

		// Layered staves collapse to the same Y position.
		if (stave.layerWithNext && allowLayering !== false) {
			y += layerSpacing
			continue
		}

		// Compute spacing from boundaries.
		// boundaryBottom = how far below the bottom staff line (positive, in half-spaces)
		// boundaryTop = how far above the top staff line (negative, in half-spaces)
		// Inter-stave gap = boundaryBottom[i] + |boundaryTop[i+1]|
		var botBound = stave.boundaryBottom || 0
		var topBound = nextStave.boundaryTop || 0
		// boundaryTop is stored as negative, so negate to get positive distance
		var gapHalfSpaces = botBound + Math.abs(topBound)

		var gapPixels = 0
		if (gapHalfSpaces > 0) {
			gapPixels = gapHalfSpaces * halfSpace
		} else {
			// Fallback when boundaries are not set (both 0):
			// Use wider spacing if lyrics exist between these staves
			var hasLyrics = false
			for (var li = i; li >= 0; li--) {
				if (li < i && staffYMap[li] !== staffYMap[i]) break
				var stLyrics = staves[li].lyrics
				if (stLyrics && stLyrics.length && stLyrics.some(function(l) { return l && l.length > 0 })) {
					hasLyrics = true
					break
				}
			}
			gapPixels = hasLyrics ? fs * 5 : fs * 2.8
		}

		// Dynamic spacing: if content extents are provided, ensure the gap
		// is large enough that content from adjacent staves doesn't overlap.
		// minPos (lowest position on staff i, negative = below staff) and
		// maxPos (highest position on staff i+1, positive = above staff)
		// are in half-space units.  The needed gap is the distance between
		// the lowest point of staff i and the highest point of staff i+1.
		// Layered staves share a Y, so use the union of each layer group.
		if (extents && extents[i] && extents[i + 1]) {
			var groupMin = extents[i].minPos
			for (var gj = i - 1; gj >= 0 && staffYMap[gj] === staffYMap[i]; gj--) {
				groupMin = Math.min(groupMin, extents[gj].minPos)
			}
			// Staff spacing is shared by every system, so the first system's
			// opening marks (staff names as text, performance styles) count
			// here even though they don't affect later system gaps.
			var headOf = function(e) { return Math.max(e.maxPos, e.headMax || 0) }
			var groupMax = headOf(extents[i + 1])
			for (var gk = i + 1; gk < staves.length - 1 && staves[gk].layerWithNext && allowLayering !== false; gk++) {
				groupMax = Math.max(groupMax, headOf(extents[gk + 1]))
			}
			var contentGap = (groupMax - groupMin) * halfSpace + padding
			gapPixels = Math.max(gapPixels, contentGap)
		}

		y += gapPixels
	}
}

/** Number of lyric lines under a staff (index of the last non-empty verse + 1). */
function lyricLineCount(stave) {
	var lyr = (stave && stave.lyrics) || []
	var n = 0
	for (var i = 0; i < lyr.length; i++) if (lyr[i] && lyr[i].length) n = i + 1
	return n
}

function lyricFontPx() { return Math.round(getFontSize() * 0.38) }
function lyricLineHeight() { return lyricFontPx() * 1.3 }

/**
 * Baseline offset (from the staff's bottom line) of lyric verse v under
 * staff si. Between staves the verse block is centered in the gap; under
 * the last staff it hangs at a fixed distance.
 */
function lyricVerseOffsetY(staves, si, v) {
	var fs = getFontSize()
	var thisY = getStaffY(si)
	var nextY = null
	for (var nsi = si + 1; nsi < staves.length; nsi++) {
		if (getStaffY(nsi) !== thisY) { nextY = getStaffY(nsi); break }
	}
	var lines = Math.max(1, lyricLineCount(staves[si]))
	var lh = lyricLineHeight()
	if (nextY !== null) return (nextY - thisY) / 2 - fs / 2 - (lines - 1) * lh / 2 + v * lh
	return fs * 1.5 + v * lh
}

/**
 * Vertical gap between systems: from the bottom line of a system's last
 * staff (group) to the top line of the next system's first staff, large
 * enough that content hanging below (lyrics, low stems, dynamics) clears
 * content standing above (high notes, tempo marks, voltas).
 */
function computeInterSystemGap(staves) {
	var fs = getFontSize()
	var minGap = fs * 1.5
	if (!currentExtents.length || !staves.length) return minGap
	var halfSpace = fs / 8
	var firstY = getStaffY(0)
	var lastY = getStaffY(staves.length - 1)
	var below = 0  // lowest position under the last staff group (bottom line = 0)
	var above = 8  // highest position over the first staff group (top line = 8)
	for (var si = 0; si < staves.length && si < currentExtents.length; si++) {
		if (getStaffY(si) === lastY) below = Math.min(below, currentExtents[si].minPos)
		if (getStaffY(si) === firstY) above = Math.max(above, currentExtents[si].maxPos)
	}
	var contentGap = (-below + (above - 8)) * halfSpace + fs * 0.6
	return Math.max(minGap, contentGap)
}

/**
 * Height needed above a system's top staff line for content standing above
 * the first staff group, in pixels.
 */
function computeSystemTopClearance(staves, includeOpening) {
	var fs = getFontSize()
	if (!currentExtents.length || !staves.length) return 0
	var firstY = getStaffY(0)
	var above = 8
	for (var si = 0; si < staves.length && si < currentExtents.length; si++) {
		// Staves under one that opens collapsed may stand at the top of a system
		var atTop = getStaffY(si) === firstY || staves.slice(0, si).every(function(st) { return opensCollapsed(st) })
		if (atTop) above = Math.max(above, includeOpening ? currentExtents[si].headMax : currentExtents[si].maxPos)
	}
	return (above - 8) * (fs / 8)
}

/** Whether a staff's first bar holds a Collapse boundary (hidden from the first system). */
function opensCollapsed(stave) {
	for (var t of stave.tokens || []) {
		if (t.type === 'Barline') return false
		if (t.type === 'Boundary' && t.style === 'Collapse') return true
	}
	return false
}

function getStaffY(staffIndex) {
	if (staffIndex >= 0 && staffIndex < staffYMap.length) {
		return staffYMap[staffIndex]
	}
	// Fallback for out-of-range (shouldn't happen)
	return getFontSize() * 4 + getFontSize() * 2.6 * staffIndex
}

function addStave(cursor, staveIndex) {
	const width = cursor.staveX - cursor.lastBarline
	const s = new Stave(width)
	s.moveTo(cursor.lastBarline, getStaffY(staveIndex))
	s.hidden = !!currentStaves[staveIndex]?.hidden
	drawing.add(s)
}

function spacerWidth() {
	return getFontSize() * 0.25
}

// NWC default text styles, by font index: StaffItalic, StaffBold, StaffLyric,
// PageTitleText, PageText, PageSmallText, User1..User6
var DEFAULT_TEXT_FONTS = [
	{ size: 10, bold: true, italic: true }, { size: 10, bold: true }, { size: 10 },
	{ size: 18, bold: true }, { size: 12 }, { size: 8 },
	{ size: 10 }, { size: 10 }, { size: 10 }, { size: 10 }, { size: 10 }, { size: 10 },
]

// Text size per point of staff size, as a fraction of the staff height
// (fontSize), measured from NWC's own rendering (references/
// what-child-is-this.png, 17 pt staff = 32 px): staff fonts scale 1:1 with
// the staff (10 pt StaffLyric = 18.9 px), page fonts less (18 pt title =
// 28 px, 12 pt credit = 13 px).
var STAFF_TEXT_SCALE = 1.0
var PAGE_TEXT_SCALE = 0.66
var PAGE_FONT_INDEXES = [3, 4, 5] // PageTitleText, PageText, PageSmallText

/**
 * CSS font for a text object using the file's font style `index`. NWC font
 * sizes are relative to the staff size (Page Setup).
 */
function textFontCss(index) {
	var f = currentTextFonts[index] || DEFAULT_TEXT_FONTS[index] || DEFAULT_TEXT_FONTS[0]
	var scale = PAGE_FONT_INDEXES.includes(index) ? PAGE_TEXT_SCALE : STAFF_TEXT_SCALE
	var px = Math.max(6, Math.round((f.size || 10) / currentStaffSizePt * scale * getFontSize()))
	return (f.italic ? 'italic ' : '') + (f.bold ? 'bold ' : '') + px + 'px ' + getMusicTextFamily()
}

// Annotation types that are skipped entirely (no glyph, no width) when hidden
var HIDEABLE_ANNOTATIONS = new Set([
	'Dynamic', 'DynamicVariance', 'Tempo', 'TempoVariance', 'PerformanceStyle',
	'Text', 'Flow', 'SustainPedal', 'Pedal', 'Instrument',
])

/**
 * Whether a token is hidden under NWC's Visibility rules:
 *   Never       — always hidden
 *   TopStaff    — shown only on the top staff of the system
 *   SingleStaff — shown only when the score displays a single staff
 *   MultiStaff  — shown only when the score displays several staves
 */
/**
 * A rest moved far off its staff: an old NWC way of hiding a rest (in
 * layered staves especially) is a vertical offset of hundreds of positions,
 * which takes it off the printed page. Such rests are hidden, and don't
 * count towards staff spacing. Real offsets stay within a few staff heights.
 */
var OFF_STAFF_REST = 48
function isOffStaffRest(tok) {
	return tok.type === 'Rest' && Math.abs(tok.position || 0) > OFF_STAFF_REST
}

function isTokenHidden(token, staveIndex) {
	if (isOffStaffRest(token)) return true
	var vis = token.Visibility
	// Default visibility is 'Always' for most objects, but 'On Top Staff' for
	// flow directions (NWC manual, Visibility property)
	if ((!vis || vis === 'Default') && token.type === 'Flow') vis = 'TopStaff'
	if (!vis || vis === 'Default' || vis === 'Always') return false
	if (vis === 'Never') return true
	var isTop = getStaffY(staveIndex) === getStaffY(0)
	var multi = staffYMap.length > 1 && getStaffY(staffYMap.length - 1) !== getStaffY(0)
	if (vis === 'TopStaff') return !isTop
	if (vis === 'SingleStaff') return multi
	if (vis === 'MultiStaff') return !multi
	return false
}

// Text fonts whose SMuFL metronome glyphs (U+ECA3..) we can use in tempo marks;
// others fall back to the Unicode note characters.
var SMUFL_TEXT_FONTS = new Set(['BravuraText', 'LelandText', 'PetalumaText', 'SebastianText', 'FinaleMaestroText'])

/**
 * Tempo marking as NWC prints it: optional text followed by a metronome
 * mark, e.g. "Adagio (♩ = 66)". The beat unit comes from beatDuration
 * (whole-note fraction; dotted values are 1.5x).
 */
function tempoMarkingText(token) {
	var bd = token.beatDuration || 0.25
	var dotted = [0.1875, 0.375, 0.75].indexOf(bd) !== -1
	var base = dotted ? bd / 1.5 : bd
	var smufl = SMUFL_TEXT_FONTS.has(MUSIC_FONTS[getMusicFont()]?.textFamily)
	var note = smufl
		? ({ 0.125: '\uECA7', 0.25: '\uECA5', 0.5: '\uECA3' })[base] || '\uECA5'
		: ({ 0.125: '\u266A', 0.25: '\u2669', 0.5: '\uD834\uDD5E' })[base] || '\u2669'
	if (dotted) note += smufl ? '\uECB7' : '.'
	var words = (token.text || '').replace(/^"|"$/g, '').trim()
	var mark = '(' + note + ' = ' + token.duration + ')'
	return words ? words + ' ' + mark : mark
}

function handleToken(token, tokenIndex, staveIndex, cursor) {
	drawing.currentStaff = staveIndex
	if (!getShowHiddenItems()) return layoutToken(token, tokenIndex, staveIndex, cursor)

	// Show hidden items: everything on a hidden staff, and hidden marks, is
	// drawn as a ghost. Hidden marks still take no room, so the visible
	// score keeps its spacing.
	var hiddenMark = HIDEABLE_ANNOTATIONS.has(token.type) && isTokenHidden(token, staveIndex)
	var ghost = hiddenMark || !!currentStaves[staveIndex]?.hidden
	if (!ghost) return layoutToken(token, tokenIndex, staveIndex, cursor)
	var staveX = cursor.staveX, padRight = cursor.lastPadRight
	drawing.markHidden = true
	try {
		layoutToken(token, tokenIndex, staveIndex, cursor)
	} finally {
		drawing.markHidden = false
		if (hiddenMark) {
			cursor.staveX = staveX
			cursor.lastPadRight = padRight
		}
	}
}

function layoutToken(token, tokenIndex, staveIndex, cursor) {
	// Store staff index on the token for playback highlight lookups
	token.staffIndex = staveIndex

	// info = tokenIndex
	// info = absCounter++ + ' : ' + tokenIndex
	let info = ''
	const staveY = getStaffY(staveIndex)

	const type = token.type
	let t, s

	// console.log('handleToken', token)
	const isBarline = type === 'Barline'
	var staveXBefore = cursor.staveX
	if (isBarline) {
		tickTracker.alignBarline(token, cursor)
	} else {
		tickTracker.alignWithMax(token, cursor)
	}

	let clef

	var hidden = isTokenHidden(token, staveIndex)
	if (hidden && HIDEABLE_ANNOTATIONS.has(type) && !getShowHiddenItems()) {
		// A hidden mark takes no room: the alignment above moved the
		// cursor to the marks at its time on other staves, which would
		// push this staff's next item (a clef change) past them
		cursor.staveX = staveXBefore
		return
	}

	switch (type) {
		default:
			console.log('Typeset: Unhandled type - ', type) // , token
			break
		case 'StaffProperties':
		case 'StaffInstrument':
			// TODO infomational purposes
			break
		case 'Boundary':
			// Staff layout commands (Collapse, NewSystem, ...): nothing to draw;
			// see computeCollapse() and applyBoundaryBreaks()
			break

		case 'Clef':
			clef = clefFromString(token.clef)
			cursor.posGlyph(clef)
			drawing.add(clef)
			cursor.incStaveX(clef.width + getFontSize() * headerGap(AFTER_CLEF_GAP))
			cursor._afterBarline = false
			break

		case 'TimeSignature':
			const sig = token.signature

			var name =
				sig === 'AllaBreve' ? 'CutCommon' : sig === 'Common' ? 'Common' : ''

			if (name) {
				t = new TimeSignature(name, 4)
				cursor.posGlyph(t)
				drawing.add(t)

				cursor.incStaveX(t.width + getFontSize() * headerGap(AFTER_TIMESIG_GAP))
			} else if (token.group && token.beat) {
				// Numeric time signature: stack numerator (top) and denominator (bottom)
				// Both glyphs share the same x position — they are vertically stacked.
				const numerator   = new TimeSignature(token.group, 6)   // upper staff half
				const denominator = new TimeSignature(token.beat,  2)   // lower staff half

				cursor.posGlyph(numerator)
				cursor.posGlyph(denominator)  // same x — intentionally stacked
				drawing.add(numerator)
				drawing.add(denominator)

				cursor.incStaveX(numerator.width + getFontSize() * headerGap(AFTER_TIMESIG_GAP))
			}

			cursor._afterBarline = false
			break
		case 'KeySignature':
			const key = new KeySignature(token.accidentals, token.clef)
			cursor.posGlyph(key)
			drawing.add(key)

			// Only add gap when key signature has visible accidentals;
			// C major (no accidentals, width=0) should not consume space.
			if (key.width > 0) {
				cursor.incStaveX(key.width + getFontSize() * headerGap(AFTER_KEYSIG_GAP))
			}
			cursor._afterBarline = false
			break

		case 'Rest':
			// BARLINE_NOTE_EXTRA is now absorbed into the barline's own gap,
			// so no separate _afterBarline indent is needed here.
			cursor._afterBarline = false

			var duration = token.duration
			var sym = {
				1: 'restWhole',
				2: 'restHalf',
				4: 'restQuarter',
				8: 'rest8th',
				16: 'rest16th',
				32: 'rest32nd',
				64: 'rest64th',
			}[duration]

			if (!sym) console.log('FAIL REST', token, duration)

			// An off-staff rest shows (with "Show hidden items") on the middle line
			s = new Glyph(sym, (isOffStaffRest(token) ? 0 : token.position) + 4) // + 4
			cursor.posGlyph(s)
			s._text = info
			// Hidden rests (filler rests in layered voices) keep their spacing
			s.hidden = hidden
			drawing.add(s)
			token.drawingNoteHead = s  // reuse same field as notes for anchor collection

			cursor.incStaveX(s.width * 1)
			cursor.tokenPadRight(s.width * calculatePadding(token.durValue))

			// Record rod/spring for spring-rod model
			token._rod = s.width
			token._spring = rossSpringWidth(token.durValue)
			break

		case 'Barline':
			s = new Barline(0, 8, token.barline || 0)
			cursor.posGlyph(s)
			s._text = info
			drawing.add(s)
			token.drawingBarline = s

			// Save the X where the barline LINE was drawn (pre-gap).
			var barlineDrawnX = cursor.staveX

			// Connect barlines to the next (non-layered) staff when connectBarsWithNext
			// is set, as one continuous line (standard grand staff engraving).
			// The glyph carries the extension so it survives wrap/page reflow.
			s.extendBelow = barConnectLength(currentStaves, staveIndex, false)
			s._connectTo = barConnectTarget(currentStaves, staveIndex, false)

			addStave(cursor, staveIndex)
			cursor.updateBarline()
			// Total gap after barline: AFTER_BARLINE_GAP + BARLINE_NOTE_EXTRA.
			// We absorb BARLINE_NOTE_EXTRA into the barline's own cursor
			// advancement so the TickTracker registers the position where the
			// first note will actually land.  Without this, a staff with an
			// extra barline would register a position that is BARLINE_NOTE_EXTRA
			// short of where its notes sit, causing notes on other staves
			// (which align via TickTracker) to be offset to the left.
			cursor.incStaveX(getFontSize() * (AFTER_BARLINE_GAP + BARLINE_NOTE_EXTRA))

			// Dual registration: barline line position (for barline-to-barline
			// alignment) and post-gap position (for note alignment).
			tickTracker.addBarline(token, barlineDrawnX, cursor.staveX)
			break

		case 'Chord':
			// BARLINE_NOTE_EXTRA is now absorbed into the barline's own gap.
			cursor._afterBarline = false

			// --- Detect seconds and compute notehead offsets ---
			// When two chord notes are a second apart (adjacent positions),
			// one notehead must be displaced to the other side of the stem.
			// For consecutive seconds, displacements alternate (toggle).
			//
			// Algorithm (matches VexFlow/MuseScore):
			//   Stems UP:   walk bottom-to-top.  First note = default (left).
			//   Stems DOWN: walk top-to-bottom.   First note = default (right).
			//   For each note, if it's a second from the previous:
			//     toggle `displaced`.  Otherwise reset to false.
			//   Displaced notes shift: right (+1) for stems up, left (-1) for stems down.
			{
				// Stem direction must match beams.js handleChord():
				// use sum of extreme positions (average of top+bottom note).
				var sortedNotes = [...token.notes].sort((a, b) => a.position - b.position)
				var chordTopPos = sortedNotes[sortedNotes.length - 1].position
				var chordBotPos = sortedNotes[0].position
				var chordStemUp = token.Stem === 'Up' || token.stem === 1 ? true :
				                  token.Stem === 'Down' || token.stem === 2 ? false :
				                  (chordTopPos + chordBotPos < 0)
				for (var ni = 0; ni < sortedNotes.length; ni++) {
					sortedNotes[ni]._chordOffsetX = 0
				}
				var displaced = false
				var lastPos = undefined
				var displacedDir = chordStemUp ? 1 : -1
				// Stems up: walk bottom-to-top (ascending).
				// Stems down: walk top-to-bottom (descending).
				var start = chordStemUp ? 0 : sortedNotes.length - 1
				var end = chordStemUp ? sortedNotes.length : -1
				var step = chordStemUp ? 1 : -1
				for (var ni = start; ni !== end; ni += step) {
					var pos = sortedNotes[ni].position
					if (lastPos !== undefined) {
						var diff = Math.abs(pos - lastPos)
						if (diff === 1) {
							displaced = !displaced  // toggle for each second
						} else {
							displaced = false        // reset for larger intervals
						}
					}
					lastPos = pos
					if (displaced) {
						sortedNotes[ni]._chordOffsetX = displacedDir
					}
				}
			}

			let tmp = cursor.staveX
			token.notes.forEach((note) => {
				cursor.staveX = tmp
				drawForNote(note, cursor, token, true)  // skip ledger — consolidated below
				// Apply second-displacement offset to the drawn notehead
				if (note._chordOffsetX && note.drawingNoteHead) {
					var nhW = note.drawingNoteHead.width
					note.drawingNoteHead.offsetX = (note.drawingNoteHead.offsetX || 0) + note._chordOffsetX * nhW
					// Shift accidental with the notehead so it stays attached
					if (note.drawingAccidental) {
						note.drawingAccidental.offsetX += note._chordOffsetX * nhW
					}
				}
			})
			// Account for rightward-displaced noteheads in chord width.
			// If any note was shifted right (seconds), the chord needs extra width.
			var hasRightDisplacement = token.notes.some(n => n._chordOffsetX > 0)
			// Consolidated ledger lines for the chord: compute the full
			// range across all notes and create a single Ledger per side.
			cursor.staveX = tmp
			var chordPositions = token.notes.map(n => n.position + 4)
			var chordMinPos = Math.min.apply(null, chordPositions)
			var chordMaxPos = Math.max.apply(null, chordPositions)
			var chordNhWidth = (token.notes[0] && token.notes[0].drawingNoteHead)
				? token.notes[0].drawingNoteHead.width : getFontSize() * 0.3
			// Effective width: add a notehead width when seconds are displaced
			var chordEffectiveWidth = chordNhWidth + (hasRightDisplacement ? chordNhWidth : 0)
			if (chordMinPos < 0) {
				var chordLedgerStart = ((chordMinPos / 2) | 0) * 2
				if (chordLedgerStart < 0) {
					var ledgerBelow = new Ledger(chordLedgerStart, 0, chordNhWidth)
					cursor.posGlyph(ledgerBelow)
					drawing.add(ledgerBelow)
				}
			}
			if (chordMaxPos > 8) {
				var chordLedgerEnd = Math.floor(chordMaxPos / 2) * 2
				if (chordLedgerEnd >= 10) {
					var ledgerAbove = new Ledger(10, chordLedgerEnd + 2, chordNhWidth)
					cursor.posGlyph(ledgerAbove)
					drawing.add(ledgerAbove)
				}
			}
			// Set parent chord's drawingNoteHead for slur/highlight anchoring.
			// Use the first child's notehead (ties use per-child noteheads directly).
			if (token.notes.length > 0 && token.notes[0].drawingNoteHead) {
				token.drawingNoteHead = token.notes[0].drawingNoteHead
			}

			// --- Chord-level articulations (drawn once, not per child note) ---
			{
				// Use same stem direction as seconds detection and beams.js
				var chordArtStemUp = chordStemUp
				// Use the outermost note on the notehead side:
				//   stem up → articulation below → anchor to lowest note
				//   stem down → articulation above → anchor to highest note
				var artAnchorPos = chordArtStemUp ? chordMinPos : chordMaxPos
				var artNoteHead = token.notes[0] && token.notes[0].drawingNoteHead
				var artNhWidth = artNoteHead ? artNoteHead.width : chordNhWidth
				var artNhX = artNoteHead ? artNoteHead.x : tmp

				var chordArtFlags = ['staccato', 'accent', 'tenuto', 'marcato', 'staccatissimo', 'fermata']
				var chordArtOffset = 0
				for (var cai = 0; cai < chordArtFlags.length; cai++) {
					var caf = chordArtFlags[cai]
					if (!token[caf]) continue
					var cabove = caf === 'fermata' ? true : !chordArtStemUp
					var caPos = cabove
						? artAnchorPos + 2 + chordArtOffset * 2
						: artAnchorPos - 2 - chordArtOffset * 2
					if (isOnLine(caPos)) caPos += cabove ? 1 : -1
					var cam = new ArticulationMark(caf, caPos)
					cursor.posGlyph(cam)
					cam.offsetX = artNhX - cam.x + (artNhWidth - cam.width) / 2
					drawing.add(cam)
					chordArtOffset++
				}
			}
			// Widen the chord's rod when seconds cause notehead displacement
			if (hasRightDisplacement && token._rod) {
				token._rod += chordNhWidth
			}
			// Rest chord: draw the rest voice in the same column, on the side
			// away from the notes' stems unless the file gives an offset
			var rvHidden = token.restVoice && (token.restVoice.hidden || isTokenHidden(token, staveIndex))
			if (token.restVoice && (!rvHidden || getShowHiddenItems())) {
				var rv = token.restVoice
				var rSym = { 1: 'restWhole', 2: 'restHalf', 4: 'restQuarter', 8: 'rest8th', 16: 'rest16th', 32: 'rest32nd', 64: 'rest64th' }[rv.duration]
				if (rSym) {
					var rPos = rv.position || (token.stem === 2 ? 4 : -4)
					var restGlyph = new Glyph(rSym, rPos + 4)
					if (rvHidden) restGlyph.hidden = true
					restGlyph.moveTo(token.drawingNoteHead ? token.drawingNoteHead.x : tmp, getStaffY(staveIndex))
					drawing.add(restGlyph)
				}
			}
			break

		case 'Note':
			drawForNote(token, cursor, token)
			break
		case 'Text':
			// token.position is user-facing NWC convention (positive=above, 0=center).
			// Convert to rendering coords: pass -(pos + 4) so Text's internal
			// negation yields positionY(pos + 4)  — same mapping notes use.
			var pos = token.position !== undefined ? token.position : 11
			// Verse numbers ("1.", "2.") sit in the lyric line just before the
			// first syllable; Text takes no width, so right-align them to end
			// a little before the note instead of overprinting its syllable.
			var isVerseNumber = /^\s*\d+\.?\s*$/.test(token.text || '') && pos < 0
			var text = token.drawingAnnotation = new Text(isVerseNumber ? token.text.trim() : token.text, -(pos + 4),
				isVerseNumber
					? { textAlign: 'right', font: Math.round(getFontSize() * 0.38) + 'px ' + getMusicTextFamily() }
					: { font: textFontCss(token.font || 0) })
			cursor.posGlyph(text)
			if (isVerseNumber) {
				text.offsetX = -getFontSize() * 0.15
				// Sit on that verse's lyric line (lyric lines are placed by the
				// layout, not at the staff positions NWC used)
				var verseNo = parseInt(token.text, 10)
				if (verseNo >= 1 && verseNo <= lyricLineCount(currentStaves[cursor.staveIndex])) {
					text.offsetY = lyricVerseOffsetY(currentStaves, cursor.staveIndex, verseNo - 1)
				}
			}
			drawing.add(text)
			break
		case 'PerformanceStyle':
			var pos = token.position !== undefined ? token.position : 9
			var text = token.drawingAnnotation = new Text(token.text, -(pos + 4), {
				font: 'italic ' + Math.round(getFontSize() * 0.39) + 'px ' + getMusicTextFamily(),
			})
			cursor.posGlyph(text)
			drawing.add(text)
			break
		case 'Tempo':
			var pos = token.position !== undefined ? token.position : 11
			var text = new Text(
				tempoMarkingText(token),
				-(pos + 4),
				{ font: 'bold ' + Math.round(getFontSize() * 0.43) + 'px ' + getMusicTextFamily() }
			)
			cursor.posGlyph(text)
			text._systemMark = true  // stays shown when its staff collapses (applyCollapse)
			drawing.add(text)
			break
		case 'Dynamic':
			var pos = token.position !== undefined ? token.position : -13
			var dynGlyph = new DynamicMarking(token.dynamic, pos + 4)
			cursor.posGlyph(dynGlyph)
			drawing.add(dynGlyph)
			token.drawingDynamic = dynGlyph
			break

		case 'DynamicVariance':
			// NWC prints a dynamic variance as a word ('mp cresc. f', NWC manual);
			// hairpin wedges are a note attribute, see layoutNoteHairpins().
			var dvStyles = ['Crescendo', 'Decrescendo', 'Diminuendo', 'Rinforzando', 'Sforzando']
			var dvStyleName = dvStyles[token.style] || 'Crescendo'
			var dvPos = token.position !== undefined ? token.position : -13
			if (dvStyleName === 'Rinforzando' || dvStyleName === 'Sforzando') {
				var dvGlyph = new DynamicMarking(dvStyleName === 'Rinforzando' ? 'rfz' : 'sfz', dvPos + 4)
				cursor.posGlyph(dvGlyph)
				drawing.add(dvGlyph)
				token.drawingDynamic = dvGlyph
			} else {
				var dvWord = { Crescendo: 'cresc.', Decrescendo: 'decresc.', Diminuendo: 'dim.' }[dvStyleName]
				var dvText = new Text(dvWord, -(dvPos + 4), {
					font: 'italic ' + Math.round(getFontSize() * 0.43) + 'px ' + getMusicTextFamily(),
				})
				cursor.posGlyph(dvText)
				drawing.add(dvText)
				token.drawingAnnotation = dvText
			}
			break

		case 'Ending':
			// Volta brackets (1st/2nd endings).
			// token.repeat is a bitmask: bit 0 = ending 1, bit 1 = ending 2, etc.
			// token.style controls the bracket appearance.
			var endingNums = []
			for (var ebi = 0; ebi < 8; ebi++) {
				if (token.repeat & (1 << ebi)) endingNums.push(ebi + 1)
			}
			var endingText = endingNums.join(', ') + '.'
			// Style: 0 = open (no right hook), 1 = closed (right hook)
			var endingClosed = token.style === 1
			var voltaWidth = getFontSize() * 4  // initial width, adjusted during reflow
			var voltaPos = 12  // above the staff
			var volta = new VoltaBracket(endingText, voltaWidth, endingClosed, voltaPos + 4)
			cursor.posGlyph(volta)
			drawing.add(volta)
			token.drawingVolta = volta
			break

		case 'Flow':
			// Flow directions: Coda, Segno, Fine, D.C., D.S., etc.
			// These are placed above the staff at the current X position.
			// They do NOT advance the cursor — they are non-spacing markers
			// that sit above the note/barline at the same beat position.
			var flowStyles = ['Coda', 'Segno', 'Fine', 'To Coda', 'D.C.', 'D.C. al Coda', 'D.C. al Fine', 'D.S.', 'D.S. al Coda', 'D.S. al Fine']
			var flowStyleName = flowStyles[token.style] || 'Coda'
			var flowPos = token.position !== undefined ? token.position : 11
			if (flowStyleName === 'Coda' || flowStyleName === 'Segno') {
				// Render as SMuFL glyph
				var flowGlyphName = flowStyleName === 'Coda' ? 'coda' : 'segno'
				var flowGlyph = token.drawingAnnotation = new Glyph(flowGlyphName, flowPos + 4)
				cursor.posGlyph(flowGlyph)
				drawing.add(flowGlyph)
			} else {
				// Render as italic text
				var flowText = token.drawingAnnotation = new Text(flowStyleName, -(flowPos + 4), {
					font: 'bold italic ' + Math.round(getFontSize() * 0.39) + 'px ' + getMusicTextFamily(),
				})
				cursor.posGlyph(flowText)
				drawing.add(flowText)
			}
			break

		case 'TempoVariance':
			// Fermata, breath marks, caesura, rit., accel., etc.
			var tvStyles = ['Breath Mark', 'Caesura', 'Fermata', 'Accelerando', 'Allargando', 'Rallentando', 'Ritardando', 'Ritenuto', 'Rubato', 'Stringendo']
			var tvStyleName = tvStyles[token.style] || 'Fermata'
			var tvPos = token.position !== undefined ? token.position : 11
			if (tvStyleName === 'Fermata') {
				var fermGlyph = token.drawingAnnotation = new ArticulationMark('fermata', tvPos + 4)
				cursor.posGlyph(fermGlyph)
				drawing.add(fermGlyph)
			} else if (tvStyleName === 'Breath Mark') {
				// Render as a comma-like mark above the staff
				var breathText = token.drawingAnnotation = new Text(',', -(tvPos + 4), {
					font: 'bold ' + Math.round(getFontSize() * 0.6) + 'px ' + getMusicTextFamily(),
				})
				cursor.posGlyph(breathText)
				drawing.add(breathText)
			} else {
				// Text-based tempo variance (rit., accel., rall., etc.)
				var tvTextMap = {
					'Accelerando': 'accel.',
					'Allargando': 'allarg.',
					'Rallentando': 'rall.',
					'Ritardando': 'rit.',
					'Ritenuto': 'riten.',
					'Rubato': 'rubato',
					'Stringendo': 'string.',
					'Caesura': '//',
				}
				var tvDisplayText = tvTextMap[tvStyleName] || tvStyleName
				var tvText = token.drawingAnnotation = new Text(tvDisplayText, -(tvPos + 4), {
					font: 'italic ' + Math.round(getFontSize() * 0.39) + 'px ' + getMusicTextFamily(),
				})
				cursor.posGlyph(tvText)
				drawing.add(tvText)
			}
			break

		case 'Pedal':
			// Sustain pedal mark below the staff. NWC SustainPedalStatus:
			// 0 = Down (depress → "Ped."), 1 = Released (lift → release star).
			var pedPos = token.position !== undefined ? token.position : -15
			var pedGlyphName = token.sustain === 1 ? 'keyboardPedalUp' : 'keyboardPedalPed'
			var pedGlyph = token.drawingAnnotation = new Glyph(pedGlyphName, pedPos + 4)
			cursor.posGlyph(pedGlyph)
			drawing.add(pedGlyph)
			break

		case 'moo':
			console.log('as', token)
			break
	}

	// Barlines handle their own TickTracker registration via addBarline()
	// inside the switch case above (dual pre-gap / post-gap registration).
	if (!isBarline) {
		tickTracker.add(token, cursor)
	}
}

function drawForNote(token, cursor, durToken, skipLedger) {
	// Use the individual note's duration if available (split-stem chords),
	// otherwise fall back to the chord/token-level duration.
	const duration = token.duration || durToken.duration
	const durValue = durToken.durValue

	// Grace note detection — grace notes are drawn at ~60% size with reduced spacing
	const isGrace = !!(token.grace || durToken.grace)
	const graceScale = isGrace ? 0.6 : 1.0

	const sym =
		duration < 2
			? 'noteheadWhole'
			: duration < 4
			? 'noteheadHalf'
			: 'noteheadBlack'

	const relativePos = token.position + 4

	// BARLINE_NOTE_EXTRA is now absorbed into the barline's own gap,
	// so no separate _afterBarline indent is needed here.
	cursor._afterBarline = false

	if (token.accidental) {
		var acc = new Accidental(token.accidental, relativePos)
		// Accidentals hang to the left of the notehead via offsetX.
		// No cursor advance — the rod captures accidental width for the
		// spring-rod model, which prevents collisions with the previous note.
		// This keeps all noteheads at the same X within chords.
		cursor.posGlyph(acc)
		acc.offsetX = -acc.width * 1.2 * graceScale
		if (isGrace) acc._graceScale = graceScale
		drawing.add(acc)
		// Store reference for tie/slur collision avoidance
		token.drawingAccidental = acc
	}

	// note head
	const noteHead = new Glyph(sym, relativePos)
	cursor.posGlyph(noteHead)
	if (isGrace) {
		noteHead._graceScale = graceScale
		// Scale stored width to match visual size — beams.js and ties.js
		// use noteHead.width for stem X and tie center calculations.
		noteHead.width *= graceScale
	}
	drawing.add(noteHead)
	const noteHeadWidth = noteHead.width

	// ledger lines (skip when called from chord — chord handles them consolidated)
	if (!skipLedger) {
		if (relativePos < 0) {
			const ledgerStart = ((relativePos / 2) | 0) * 2
			if (ledgerStart < 0) {
				const ledger = new Ledger(ledgerStart, 0, noteHeadWidth)
				cursor.posGlyph(ledger)
				drawing.add(ledger)
			}
		} else if (relativePos > 8) {
			const ledgerEnd = Math.floor(relativePos / 2) * 2
			if (ledgerEnd >= 10) {
				const ledger = new Ledger(10, ledgerEnd + 2, noteHeadWidth)
				cursor.posGlyph(ledger)
				drawing.add(ledger)
			}
		}
	}

	token.drawingNoteHead = noteHead

	// Syllables belong to the chord, not its member notes: draw them once,
	// with the chord's first note.
	var lyricOwner = durToken || token
	var drawsLyrics = lyricOwner === token || (lyricOwner.notes && lyricOwner.notes[0] === token)
	var verses = drawsLyrics ? (lyricOwner.texts || (lyricOwner.text ? [lyricOwner.text] : [])) : []
	var lyricWidth = 0
	if (drawsLyrics) lyricOwner._verseWidths = []
	for (var vi = 0; vi < verses.length; vi++) {
		if (!verses[vi]) continue
		// Strip trailing hyphens for display — NWC draws hyphens as dashes
		// centered between note positions, not on the syllable text itself.
		// '_' joins words onto one note (NWC); it prints as a space.
		var displayText = verses[vi].replace(/-$/, '').replace(/_/g, '\u00a0')
		if (!displayText) continue
		var lyricFont = lyricFontPx() + 'px ' + getMusicTextFamily()
		var text = new Text(displayText, 0, {
			font: lyricFont,
			textAlign: 'left',
		})
		cursor.posGlyph(text)
		text.offsetY = lyricVerseOffsetY(currentStaves, cursor.staveIndex, vi)
		drawing.add(text)

		// Measure lyric text width for spring-rod spacing.
		// The rod of a note should be at least as wide as its widest
		// syllable so syllables don't overlap when springs compress.
		var ctx = window.ctx
		if (ctx) {
			ctx.save()
			ctx.font = lyricFont
			var verseW = ctx.measureText(displayText).width
			lyricOwner._verseWidths[vi] = verseW
			lyricWidth = Math.max(lyricWidth, verseW)
			ctx.restore()
		}
	}
	if (lyricWidth) lyricOwner._lyricWidth = lyricWidth

	/*

	if (requireStem && !stemUp) {
		// stem down
		const stem = new Stem(relativePos - 7)
		cursor.posGlyph(stem)
		drawing.add(stem)

		let flag
		if (requireFlag) {
			flag = new Glyph(`flag${duration}thDown`, relativePos - 7 - 0.5)
			cursor.posGlyph(flag)
			flag._text = info
			drawing.add(flag)
			space = Math.max(space, flag.width || 0)
		}

		cursor.incStaveX(space)
	} else if (requireStem && stemUp) {
		cursor.incStaveX(noteHeadWidth)

		let flag

		// stem up
		const stem = new Stem(relativePos)
		cursor.posGlyph(stem)
		drawing.add(stem)
		// cursor.incStaveX(stem.width);

		// Flags
		if (requireFlag) {
			flag = new Glyph(`flag${duration}thUp`, relativePos + 7)
			cursor.posGlyph(flag)
			flag._text = info
			drawing.add(flag)
			cursor.incStaveX(flag.width)
		}
	} else {
		cursor.incStaveX(noteHeadWidth)
	}
	*/

	cursor.incStaveX(noteHeadWidth)

	// Determine if note will have stem up with flag
	const hasStem = duration >= 2
	const hasFlag = duration >= 8 && (!token.beam || token.beam === 0)
	const stemUp = token.Stem === 'Up' || token.stem === 1 ? true :
	               token.Stem === 'Down' || token.stem === 2 ? false :
	               token.position < 0
	
	// If stem up with flag, add small space before dot
	if (hasStem && hasFlag && stemUp) {
		cursor.incStaveX(spacerWidth())
	}

	for (let i = 0; i < token.dots; i++) {
		var adjust = isOnLine(relativePos) ? 1 : 0
		const dot = new Dot(relativePos + adjust - 0.2)
		cursor.posGlyph(dot)
		drawing.add(dot)
		cursor.incStaveX(dot.width)
	}

	// --- Articulation glyphs ---
	// Articulations are placed on the notehead side (opposite the stem):
	//   stem up → articulation below,  stem down → articulation above.
	// Multiple articulations stack outward from the notehead.
	// Staff-line avoidance: nudge into the nearest space so dots aren't hidden.
	// For chords, articulations are drawn once at the chord level (not per child note).
	if (!skipLedger) {
	var articulationFlags = ['staccato', 'accent', 'tenuto', 'marcato', 'staccatissimo', 'fermata']
	var artOffset = 0
	for (var ai = 0; ai < articulationFlags.length; ai++) {
		var artFlag = articulationFlags[ai]
		if (!token[artFlag] && !(durToken && durToken[artFlag])) continue
		// Place above if stem down, below if stem up (standard engraving).
		// Fermata always goes above.
		var above = artFlag === 'fermata' ? true : !stemUp
		var artPos = above
			? relativePos + 2 + artOffset * 2
			: relativePos - 2 - artOffset * 2
		// Avoid landing on a staff line (e.g. staccato dot would be invisible)
		if (isOnLine(artPos)) artPos += above ? 1 : -1
		var artMark = new ArticulationMark(artFlag, artPos)
		cursor.posGlyph(artMark)
		// Align with the notehead: cursor has advanced past it,
		// so pull back to noteHead.x and center within the notehead width.
		artMark.offsetX = noteHead.x - artMark.x + (noteHeadWidth - artMark.width) / 2
		drawing.add(artMark)
		artOffset++
	}
	}

	// cursor.incStaveX(spacerWidth())
	cursor.tokenPadRight(spacerWidth())

	// Account for stem width on notes that will have stems
	const stemBuffer = hasStem ? spacerWidth() * 2 : 0

	// Grace notes get minimal padding — they should be tight against the next note
	if (isGrace) {
		cursor.tokenPadRight(spacerWidth() * 0.5)
	} else {
		var spaceMultiplier = calculatePadding(durValue || token.durValue)
		cursor.tokenPadRight(noteHead.width * spaceMultiplier + stemBuffer)
		// Leave room for this note's lyric before the next note
		var lyricW = durToken._lyricWidth || token._lyricWidth || 0
		if (lyricW) {
			var lyricPad = noteHead.x + lyricW + spacerWidth() * 0.5 - cursor.staveX
			if (lyricPad > cursor.lastPadRight) cursor.tokenPadRight(lyricPad)
		}
	}

	// --- Record rod (rigid width) and spring (elastic gap) for spring-rod model ---
	// Rod = physical width of the note unit that cannot be compressed.
	// Spring = ideal duration-proportional gap after the note.
	// For chords, durToken is the parent chord; rod accumulates across children
	// but we take the max since chord notes share horizontal space.
	var accWidth = token.accidental ? (acc.width * 1.2 * graceScale) : 0
	var dotTotalWidth = 0
	for (let di = 0; di < token.dots; di++) dotTotalWidth += getFontSize() * 0.15
	var flagExtraWidth = (hasStem && hasFlag && stemUp) ? spacerWidth() : 0
	var thisRod = accWidth + noteHeadWidth + dotTotalWidth + flagExtraWidth

	// If this note carries a lyric syllable, the rod must be at least as
	// wide as the text so adjacent syllables don't overlap when springs
	// compress.  Add a small gap (half spacerWidth) for breathing room.
	var lyricW = (durToken || token)._lyricWidth || 0
	if (lyricW > 0) {
		thisRod = Math.max(thisRod, lyricW + spacerWidth() * 0.5)
	}

	// For chords (durToken !== token), take the max rod across child notes
	if (durToken !== token) {
		durToken._rod = Math.max(durToken._rod || 0, thisRod)
	} else {
		durToken._rod = thisRod
	}
	if (!isGrace) {
		durToken._spring = rossSpringWidth(durValue || token.durValue)
	} else {
		// Grace notes: duration-proportional spring scaled to 40% — tight
		// but not fixed, so different grace-note durations still get
		// slightly different spacing.
		durToken._spring = rossSpringWidth(durValue || token.durValue) * 0.4
	}
}

function isOnLine(pos) {
	return pos % 2 == 0
}

function calculatePadding(durValue) {
	// Improved spacing: logarithmic scale for better visual balance
	// Whole notes get more space, shorter notes get proportionally less
	const duration = durValue.value()
	
	// Base spacing on note duration with diminishing returns.
	// Scale by springDensity / 1.5 so the density slider affects both
	// the spring model and the legacy model proportionally.
	const densityScale = getSpringDensity() / 1.5
	// sqrt(quarter * 16) = 2.0 is our "quarter baseline".  Proportionality
	// interpolates between uniform (quarterBaseline) and the actual sqrt value.
	const rawSpacing = Math.sqrt(duration * 16)
	const quarterBaseline = 2.0   // sqrt(0.25 * 16)
	const prop = getDurationProportionality()
	const baseSpacing = (quarterBaseline + (rawSpacing - quarterBaseline) * prop) * densityScale
	
	// Clamp between reasonable bounds
	const clamped = Math.min(Math.max(baseSpacing, 0.5), 10)

	// Apply rod/spring balance so it affects line breaking (not just justification).
	// Rod portion (1.0) = minimum readable spacing (one notehead width of gap).
	// Spring portion = anything above 1.0, scaled by balance.
	// balance=0: tight (rod-only), balance=1: standard, balance>1: extra wide.
	const balance = getRodSpringBalance()
	const rodMin = Math.min(clamped, 1.0)
	const springExtra = Math.max(0, clamped - 1.0)
	return rodMin + springExtra * balance
}

function clefFromString(str) {
	switch (str) {
		case 'treble':
			return new Claire.TrebleClef()
		case 'bass':
			return new Claire.BassClef()
		case 'alto':
			return new Claire.AltoClef()
		case 'percussion':
		default:
			console.log('ERR unknown clef', str)
			return new Claire.AltoClef()
	}
}

export { score, renderPage, getTitleFields, computeCollapse, computeSystemBreaks, withEndBoundary, computeStaffExtents, isOffStaffRest, fileStaffSizePt, dpOptimalBreaks, computeBadness, buildBarlineMap, computeJustifyX, setPlaybackHighlighter, setInkBleedRenderer, reflowIfSparse }
