/**
 * crawlcove-sheets — the pure part. Plain script, no import/export, so the
 * same file runs unchanged inside Google Apps Script (V8) and under Node for
 * the tests. Everything that touches SpreadsheetApp lives in Code.js.
 *
 * Reads a Crawl Cove crawl export (JSON per crawlcove-export-spec 1.0.0, or
 * the app's CSV export: the same 29 fields plus CSV-only columns) and turns it into the rows
 * of an audit workbook. Issue rules match crawlcove-mcp's get_issues, so a
 * number in the sheet agrees with what an assistant would report.
 */

var CC_TITLE_MAX = 60
var CC_META_MAX = 160

var CC_ISSUE_TYPES = [
  ['broken-page', 'Broken page', 'Returned 4xx/5xx or could not be fetched'],
  ['missing-title', 'Missing title', 'No <title>'],
  ['long-title', 'Long title', '<title> over ' + CC_TITLE_MAX + ' characters'],
  ['duplicate-title', 'Duplicate title', 'Same <title> on more than one page'],
  ['missing-meta-description', 'Missing meta description', 'No <meta name="description">'],
  ['long-meta-description', 'Long meta description', 'Over ' + CC_META_MAX + ' characters'],
  ['missing-h1', 'Missing H1', 'No <h1> on a 200 page'],
  ['multiple-h1', 'Multiple H1', 'More than one <h1>'],
  ['noindex', 'Noindex', 'Robots noindex directive'],
  ['redirect-chain', 'Redirect chain', '2 or more redirect hops'],
  ['missing-canonical', 'Missing canonical', 'Indexable page without a canonical']
]

var CC_CSV_COLUMNS = ['URL', 'Final URL', 'Status', 'Content-Type', 'Depth', 'Indexable', 'Title', 'Title length', 'Meta description', 'Meta length', 'Canonical', 'HTML lang', 'Robots meta', 'X-Robots-Tag', 'H1 count', 'Word count', 'Internal links', 'External links', 'Images', 'Images missing alt', 'Response time (ms)', 'Byte size', 'Rendered', 'Redirect hops', 'Fetch error', 'Schema blocks', 'hreflang count', 'Content fingerprint', 'Findings']
var CC_JSON_FIELDS = ['url', 'finalUrl', 'statusCode', 'contentType', 'depth', 'indexable', 'title', 'titleLength', 'metaDescription', 'metaLength', 'canonical', 'htmlLang', 'robotsMeta', 'xRobotsTag', 'h1Count', 'wordCount', 'linksInternal', 'linksExternal', 'imageCount', 'imagesMissingAlt', 'responseTimeMs', 'byteSize', 'rendered', 'redirectHops', 'fetchError', 'schemaBlocks', 'hreflangCount', 'contentFingerprint', 'findingsCount']

/**
 * What Sheets would read as a formula. Page titles come from strangers' sites,
 * so a cell like =IMPORTXML(...) must land as text. Same rule as the app's CSV.
 */
var CC_FORMULA = /^\s*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]|^[\t\r]/
function ccUnguard(v) { return typeof v === 'string' && v.charAt(0) === "'" && CC_FORMULA.test(v.slice(1)) ? v.slice(1) : v }
function ccGuard(v) { return typeof v === 'string' && CC_FORMULA.test(v) ? "'" + v : v }
function ccGuardRows(rows) { return rows.map(function (r) { return r.map(ccGuard) }) }

/** RFC 4180 CSV → rows. Handles a BOM, quoted commas/newlines, doubled quotes, CRLF. */
function ccParseCsv(text) {
  var rows = [], row = [], field = '', i = 0, q = false
  if (text.charCodeAt(0) === 0xfeff) i = 1
  while (i < text.length) {
    var c = text[i]
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue }
        q = false; i++; continue
      }
      field += c; i++; continue
    }
    if (c === '"') { q = true; i++; continue }
    if (c === ',') { row.push(field); field = ''; i++; continue }
    if (c === '\r' || c === '\n') {
      row.push(field); field = ''; rows.push(row); row = []
      if (c === '\r' && text[i + 1] === '\n') i++
      i++; continue
    }
    field += c; i++
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row) }
  return rows.filter(function (r) { return !(r.length === 1 && r[0] === '') })
}

function ccInt(v) { if (v === null || v === undefined || v === '') return null; var n = Number(v); return isFinite(n) ? n : null }
function ccStr(v) { if (v === null || v === undefined) return null; v = String(v); return v === '' ? null : v }
// Chinese, Japanese and Korean characters are drawn as wide as two letters: how many to add.
function ccWide(text) { return (text.match(/[\u1100-\u115F\u2E80-\u303E\u3041-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/g) || []).length }
function ccBool(v) { return v === true || v === 'yes' || v === 'true' || v === 'TRUE' }

/** The CSV-only columns (Inlinks, H1, Schema types…): every header the JSON export has no field for. */
function ccExtraHeader(header) {
  return header.filter(function (h, i) { return h !== '' && header.indexOf(h) === i && CC_CSV_COLUMNS.indexOf(h) === -1 })
}

/** The app's CSV export → the same page objects as the JSON export, plus the CSV-only cells in p.extra. */
function ccPagesFromCsv(text) {
  var rows = ccParseCsv(text)
  if (rows.length === 0) throw new Error('Empty CSV.')
  var header = rows[0].map(function (h) { return h.trim() })
  var idx = {}
  CC_CSV_COLUMNS.forEach(function (col, n) {
    var i = header.indexOf(col)
    if (i !== -1) idx[CC_JSON_FIELDS[n]] = i
  })
  if (idx.url === undefined) throw new Error('This CSV has no "URL" column. Export it from Crawl Cove → Reports → Export CSV. (Got: ' + header.slice(0, 6).join(', ') + ')')
  var ints = { statusCode: 1, depth: 1, titleLength: 1, metaLength: 1, h1Count: 1, wordCount: 1, linksInternal: 1, linksExternal: 1, imageCount: 1, imagesMissingAlt: 1, responseTimeMs: 1, byteSize: 1, redirectHops: 1, schemaBlocks: 1, hreflangCount: 1, findingsCount: 1 }
  var bools = { indexable: 1, rendered: 1 }
  var extraCols = ccExtraHeader(header)
  return rows.slice(1).map(function (row) {
    var p = {}
    CC_JSON_FIELDS.forEach(function (f) {
      var v = idx[f] === undefined ? undefined : ccUnguard(row[idx[f]])
      if (bools[f]) p[f] = ccBool(v)
      else if (ints[f]) p[f] = ccInt(v)
      else p[f] = ccStr(v)
    })
    if (p.redirectHops === null) p.redirectHops = 0
    if (p.schemaBlocks === null) p.schemaBlocks = 0
    if (p.hreflangCount === null) p.hreflangCount = 0
    if (p.findingsCount === null) p.findingsCount = 0
    if (p.contentFingerprint === null) p.contentFingerprint = ''
    p.extra = {}
    extraCols.forEach(function (h) { var v = ccUnguard(row[header.indexOf(h)]); p.extra[h] = v === undefined ? '' : v })
    return p
  }).filter(function (p) { return p.url !== null })
}

/** Accept JSON export text, CSV export text, or an already-parsed export object. */
function ccLoad(input) {
  var data = input
  if (typeof input === 'string') {
    var t = input.replace(/^﻿/, '').trim()
    if (t[0] === '{' || t[0] === '[') data = JSON.parse(t)
    else return { source: 'csv', exportedAt: null, auditRunId: null, runIncomplete: false, pages: ccPagesFromCsv(input) }
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.pages)) throw new Error('Not a Crawl Cove export: expected an object with a "pages" array (crawlcove-export-spec 1.0.0).')
  return { source: 'json', exportedAt: data.exportedAt || null, auditRunId: data.auditRunId === undefined ? null : data.auditRunId, runIncomplete: !!data.runIncomplete, pages: data.pages }
}

/** "none" is Google's short form of "noindex, nofollow"; "max-image-preview: none" is about pictures. */
function ccSaysNoindex(directives) {
  return /(^|[\s,])(noindex|none)(?=[\s,]|$)/i.test((directives || '').replace(/max-[a-z-]+\s*:\s*[^\s,]+/gi, ''))
}

/** The header's noindex, for Google or for everyone: a rule for another crawler ("otherbot: noindex, nofollow") holds until the next name. */
function ccHeaderSaysNoindex(header) {
  var forGoogle = true
  var parts = (header || '').split(',')
  for (var i = 0; i < parts.length; i++) {
    var named = /^\s*(?!max-|unavailable_after)([\w-]+)\s*:\s*([\s\S]*)$/i.exec(parts[i])
    if (named) forGoogle = /^googlebot$/i.test(named[1])
    if (forGoogle && ccSaysNoindex(named ? named[2] : parts[i])) return true
  }
  return false
}

function ccIsNoindex(p) {
  return ccSaysNoindex(p.robotsMeta) || ccHeaderSaysNoindex(p.xRobotsTag)
}

/**
 * Absolute form of a URL without its #fragment, resolving a root-relative or
 * protocol-relative href against base. Apps Script has no URL class, so this
 * covers what a canonical tag holds in practice and leaves anything else as is.
 */
function ccAbsolute(href, base) {
  var u = String(href).split('#')[0]
  if (/^https?:\/\//i.test(u)) return u
  var m = /^(https?:)\/\/([^\/?#]+)/i.exec(base || '')
  if (!m) return u
  if (u.indexOf('//') === 0) return m[1] + u
  if (u.charAt(0) === '/') return m[1] + '//' + m[2] + u
  return u
}

/** True when the page's canonical names a different URL (a ?sort= variant, a print view). */
function ccCanonicalizesElsewhere(p) {
  if (!p.canonical) return false
  var own = p.finalUrl || p.url
  var target = ccAbsolute(p.canonical, own)
  return target !== ccAbsolute(p.url) && target !== ccAbsolute(own)
}

/**
 * Pages that compete in search, the only ones whose shared title is a duplicate: a 200
 * page that did not redirect, is not noindex and does not canonicalise elsewhere.
 * Same rule as seo-mcp-server 1.1.0 and seo-crawl-export-js 1.1.0.
 */
function ccCompetes(p) {
  return p.statusCode === 200 && !p.fetchError && !(p.redirectHops > 0) && !ccIsNoindex(p) && !ccCanonicalizesElsewhere(p)
}

/** A 401, 403, 418 or 429 is the site turning the crawler away, not a dead page: say so. Same words as seo-mcp-server. */
function ccFailure(status) {
  return 'HTTP ' + status + ([401, 403, 418, 429].indexOf(status) === -1 ? '' : ': the site refused the crawler, so this page was not checked. It may work in a browser')
}

/** Issues per page, same rules as seo-mcp-server get_issues. Returns [{type, url, detail}]. */
function ccIssues(pages) {
  var out = []
  var titleCounts = {}
  pages.forEach(function (p) { if (p.title && ccCompetes(p)) titleCounts[p.title] = (titleCounts[p.title] || 0) + 1 })
  pages.forEach(function (p) {
    var okHtml = p.statusCode === 200 && !p.fetchError
    if (p.fetchError || p.statusCode === null || p.statusCode >= 400) {
      out.push({ type: 'broken-page', url: p.url, detail: p.fetchError || ccFailure(p.statusCode) })
    }
    if (p.redirectHops >= 2) out.push({ type: 'redirect-chain', url: p.url, detail: p.redirectHops + ' hops → ' + p.finalUrl })
    if (!okHtml) return
    if (!p.title || p.title.trim() === '') out.push({ type: 'missing-title', url: p.url, detail: 'no <title>' })
    else {
      var tl = p.titleLength === null || p.titleLength === undefined ? p.title.length : p.titleLength
      if (tl > CC_TITLE_MAX) out.push({ type: 'long-title', url: p.url, detail: tl + ' chars: "' + p.title + '"' })
      if (ccCompetes(p) && titleCounts[p.title] > 1) out.push({ type: 'duplicate-title', url: p.url, detail: '"' + p.title + '" is used on ' + titleCounts[p.title] + ' pages' })
    }
    if (!p.metaDescription || p.metaDescription.trim() === '') out.push({ type: 'missing-meta-description', url: p.url, detail: 'no meta description' })
    else {
      var ml = p.metaLength === null || p.metaLength === undefined ? p.metaDescription.length : p.metaLength
      if (ml > CC_META_MAX) out.push({ type: 'long-meta-description', url: p.url, detail: ml + ' chars' })
    }
    if (p.h1Count === 0) out.push({ type: 'missing-h1', url: p.url, detail: 'no <h1>' })
    else if (p.h1Count !== null && p.h1Count > 1) out.push({ type: 'multiple-h1', url: p.url, detail: p.h1Count + ' <h1> elements' })
    if (ccIsNoindex(p)) out.push({ type: 'noindex', url: p.url, detail: ccSaysNoindex(p.robotsMeta) ? 'robots: ' + p.robotsMeta : 'X-Robots-Tag: ' + p.xRobotsTag })
    if (p.indexable && !p.canonical) out.push({ type: 'missing-canonical', url: p.url, detail: 'indexable page without a canonical' })
  })
  return out
}

/** Everything the workbook needs, as arrays of rows (header first). */
function ccBuildWorkbook(dataset) {
  var pages = dataset.pages
  var issues = ccIssues(pages)
  var byType = {}
  issues.forEach(function (i) { byType[i.type] = (byType[i.type] || 0) + 1 })
  var byStatus = {}
  pages.forEach(function (p) {
    var k = p.fetchError ? 'Fetch error' : p.statusCode === null ? 'No response' : String(p.statusCode)
    byStatus[k] = (byStatus[k] || 0) + 1
  })
  var indexable = pages.filter(function (p) { return p.indexable }).length
  var label = {}
  CC_ISSUE_TYPES.forEach(function (t) { label[t[0]] = t[1] })

  var summary = [
    ['Crawl Cove audit', ''],
    ['Pages crawled', pages.length],
    ['Indexable pages', indexable],
    ['Pages with issues', Object.keys(issues.reduce(function (m, i) { m[i.url] = 1; return m }, {})).length],
    ['Issues found', issues.length],
    ['Exported at', dataset.exportedAt || ''],
    ['Audit run', dataset.auditRunId === null ? '' : dataset.auditRunId],
    ['Crawl incomplete', dataset.runIncomplete ? 'yes' : 'no'],
    ['Source', dataset.source === 'csv' ? 'CSV export' : 'JSON export'],
    ['', ''],
    ['Made with Crawl Cove', 'https://crawlcove.com/?utm_source=sheets&utm_medium=referral&utm_campaign=seo-audit-google-sheets']
  ]

  var extraCols = pages.length && pages[0].extra ? Object.keys(pages[0].extra) : []
  var pagesRows = [CC_CSV_COLUMNS.concat(['Issues on page'], extraCols)]
  var issuesPerUrl = {}
  issues.forEach(function (i) { issuesPerUrl[i.url] = (issuesPerUrl[i.url] || 0) + 1 })
  pages.forEach(function (p) {
    pagesRows.push(CC_JSON_FIELDS.map(function (f) {
      var v = p[f]
      if (v === null || v === undefined) return ''
      if (typeof v === 'boolean') return v ? 'yes' : 'no'
      return v
    }).concat([issuesPerUrl[p.url] || 0], extraCols.map(function (h) { return p.extra[h] })))
  })

  var issuesRows = [['Issue', 'URL', 'Detail']]
  issues.forEach(function (i) { issuesRows.push([label[i.type] || i.type, i.url, i.detail]) })

  var byTypeRows = [['Issue', 'Pages', 'What it means']]
  CC_ISSUE_TYPES.forEach(function (t) { byTypeRows.push([t[1], byType[t[0]] || 0, t[2]]) })

  var byStatusRows = [['Status', 'Pages']]
  Object.keys(byStatus).sort().forEach(function (k) { byStatusRows.push([k, byStatus[k]]) })

  var flagsRows = [['URL', 'Title', 'Title length', 'Title flag', 'Meta description', 'Meta length', 'Meta flag']]
  pages.forEach(function (p) {
    if (!(p.statusCode === 200 && !p.fetchError)) return
    var tl = p.title ? (p.titleLength === null || p.titleLength === undefined ? p.title.length : p.titleLength) : 0
    var ml = p.metaDescription ? (p.metaLength === null || p.metaLength === undefined ? p.metaDescription.length : p.metaLength) : 0
    var tf = !p.title ? 'missing' : tl > CC_TITLE_MAX ? 'too long' : tl + ccWide(p.title) < 30 ? 'short' : 'ok'
    var mf = !p.metaDescription ? 'missing' : ml > CC_META_MAX ? 'too long' : ml + ccWide(p.metaDescription) < 70 ? 'short' : 'ok'
    flagsRows.push([p.url, p.title || '', tl, tf, p.metaDescription || '', ml, mf])
  })

  return {
    summary: ccGuardRows(summary),
    pages: ccGuardRows(pagesRows),
    issues: ccGuardRows(issuesRows),
    issuesByType: byTypeRows,
    pagesByStatus: byStatusRows,
    titleMetaFlags: ccGuardRows(flagsRows),
    counts: { pages: pages.length, indexable: indexable, issues: issues.length }
  }
}

if (typeof module !== 'undefined') {
  module.exports = { ccParseCsv: ccParseCsv, ccPagesFromCsv: ccPagesFromCsv, ccLoad: ccLoad, ccIssues: ccIssues, ccBuildWorkbook: ccBuildWorkbook, CC_ISSUE_TYPES: CC_ISSUE_TYPES, CC_CSV_COLUMNS: CC_CSV_COLUMNS }
}
