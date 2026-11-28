/**
 * Cross-staff alignment tracker.
 *
 * Aligns tokens (notes, barlines, etc.) by their tabValue / tabUntilValue
 * across multiple staves.  The staff whose tokens occupy the most horizontal
 * space determines where tokens on other staves are placed.
 *
 * Barline alignment is tracked separately from note alignment:
 * - barlineTicks: stores where barline LINES are drawn (pre-gap), so
 *   matching barlines on different staves stack vertically.
 * - maxTicks: stores the furthest cursor position after each time slot
 *   (including post-gap for barlines), so notes on every staff land
 *   past all barline gaps.
 *
 * Items that take no time (mid-piece clef, key and time signature changes,
 * dynamics, tempo marks...) share their time with the notes after them.
 * Their ends are kept apart (zeroEnds): a mid-piece change starts after the
 * barline and the notes before it, not after other staves' items at its
 * time, which would set each staff's change further right than the last.
 * Everything else at that time, notes included, starts after them all.
 *
 * @param {number} xStretch - multiplier for lastPadRight in add().
 */
class TickTracker {
	constructor(xStretch) {
		this._xStretch = xStretch || 1.0
		this.reset()
	}

	reset() {
		this.maxTicks = {}
		this.barlineTicks = {}
		this.zeroEnds = {}
		// Notes and rests by start time, in time order, each with the x
		// just past its glyph and the greatest such x up to it (see earliestAfter)
		this.starts = []
	}

	/**
	 * Remember where a timed token's glyph ends, by the time it starts at.
	 * The list stays sorted by time; the layout feeds tokens in time order
	 * across the staves, so an append is the common case.
	 */
	_addStart(tick, x) {
		const starts = this.starts
		let i = starts.length
		while (i > 0 && starts[i - 1].tick > tick) i--
		starts.splice(i, 0, { tick, x, max: 0 })
		for (let k = Math.max(i, 1); k < starts.length; k++) {
			starts[k].max = Math.max(starts[k].x, starts[k - 1].max)
		}
		if (i === 0) starts[0].max = starts[0].x
	}

	/**
	 * The x just past the glyph of every token that started before `tick`:
	 * a token at that time goes to the right of them, whatever staff they
	 * are on. The ends registered in maxTicks only reach tokens that end
	 * exactly at `tick`; a voice at a beat under another voice's odd
	 * tuplet, or a long note under short ones, has no such neighbour.
	 */
	earliestAfter(tick) {
		const starts = this.starts
		let lo = 0, hi = starts.length
		while (lo < hi) {
			const mid = (lo + hi) >> 1
			if (starts[mid].tick < tick) lo = mid + 1
			else hi = mid
		}
		return lo > 0 ? starts[lo - 1].max : -Infinity
	}

	/**
	 * Register a non-barline token's end position.
	 * Called after a note/chord/rest/clef/etc. has been laid out.
	 */
	add(token, cursor) {
		if (token.Visibility === 'hidden') return

		const refValue = token.tabUntilValue
		const ends = takesNoTime(token) ? this.zeroEnds : this.maxTicks
		const which = ends[refValue]

		// A token that starts later goes past this glyph and half the room
		// it keeps after itself (the room before its own next note)
		if (token.durValue && token.tabValue != null) {
			this._addStart(token.tabValue, cursor.staveX + 0.5 * (cursor.lastPadRight || 0) * this._xStretch)
		}

		const x = cursor.staveX + cursor.lastPadRight * this._xStretch || 0
		if (!which || x > which.staveX) {
			ends[refValue] = {
				cursor,
				staveX: x,
				token: token,
			}
		}
	}

	/**
	 * Register a barline's positions for dual-purpose alignment:
	 * - barlineTicks[T] = where the barline LINE was drawn (pre-gap).
	 *   Only the FIRST barline at a given time sets this, so that matching
	 *   barlines on other staves align with the first (not extra) barline.
	 * - maxTicks[T] = post-gap cursor position, so notes on other staves
	 *   are pushed past the barline gap.
	 */
	addBarline(token, drawnX, postGapX) {
		const key = token.tabValue
		// Only register the first barline position at this time value.
		// Extra barlines on the same staff at the same time advance the
		// cursor (creating visual space) but don't shift the alignment
		// target for matching barlines on other staves.
		if (!(key in this.barlineTicks)) {
			this.barlineTicks[key] = drawnX
		}
		// Always update maxTicks with the latest post-gap position so
		// notes on every staff land past all barline gaps at this time.
		const which = this.maxTicks[key]
		if (!which || postGapX > which.staveX) {
			this.maxTicks[key] = {
				cursor: null,
				staveX: postGapX,
				token: token,
			}
		}
	}

	/**
	 * Align a non-barline token to the widest position registered for
	 * its tabValue.  Uses Math.max so the cursor never snaps backward
	 * (prevents notes jumping back past a barline gap on their own staff).
	 */
	alignWithMax(token, cursor) {
		let moveX = cursor.staveX

		if (cursor.lastPadRight) {
			moveX += cursor.lastPadRight * this._xStretch
		}

		const key = token.tabValue
		if (key && key in this.maxTicks) {
			const which = this.maxTicks[key]
			moveX = Math.max(moveX, which.staveX)
		}
		if (key && key in this.zeroEnds && !isMidPieceChange(token)) {
			moveX = Math.max(moveX, this.zeroEnds[key].staveX)
		}
		if (key != null) {
			// Past the glyphs of the tokens that began before this time
			moveX = Math.max(moveX, this.earliestAfter(key))
		}

		cursor.staveX = moveX
		return false
	}

	/**
	 * Align a barline using barlineTicks (matching barlines on other
	 * staves) with maxTicks as fallback (position after preceding notes).
	 */
	alignBarline(token, cursor) {
		let moveX = cursor.staveX
		const key = token.tabValue
		if (key && key in this.barlineTicks) {
			// Snap to the first matching barline across staves
			moveX = Math.max(moveX, this.barlineTicks[key])
		} else if (key && key in this.maxTicks) {
			// No barline registered yet — position after preceding notes
			moveX = Math.max(moveX, this.maxTicks[key].staveX)
		}
		if (key && !(key in this.barlineTicks) && key in this.zeroEnds) {
			moveX = Math.max(moveX, this.zeroEnds[key].staveX)
		}
		// Past every note that began before the bar's end on any staff: an
		// empty staff's barline, laid out first at its time, otherwise lands
		// where its own cursor stopped, and the first staff's barlines are
		// what the line breaker measures the bars by.
		if (key != null && !(key in this.barlineTicks)) {
			moveX = Math.max(moveX, this.earliestAfter(key))
		}
		cursor.staveX = moveX
	}
}

const CHANGE_TYPES = new Set(['Clef', 'KeySignature', 'TimeSignature'])

/** A barline-free item that takes no time on the timeline (grace notes do). */
function takesNoTime(token) {
	return token.tabUntilValue === token.tabValue && !token.durValue
}

/** A clef, key or time signature change after the header (see the interpreter). */
function isMidPieceChange(token) {
	return CHANGE_TYPES.has(token.type) && takesNoTime(token)
}

export { TickTracker }
