/*
 * bridge_custom_viz.js
 * Bridge: a waterfall for queries that use more than one dimension or measure.
 *
 * Steps
 *   Auto — one bar per measure when the query has no dimension or more than one
 *   measure; otherwise one bar per row.
 *   One bar per row — each row is a change. Several dimensions are joined into
 *   the bar label. Choose which measure to plot when the query has several.
 *   One bar per measure — each measure is a step. Each dimension value becomes
 *   its own bridge (Opening, New, Lost, Closing, repeated per campus).
 *   Combined — one bridge: opening totals once, then each dimension's change
 *   measures (Toronto New, Toronto Lost, Vancouver New, Vancouver Lost), then
 *   closing totals once. Totals are summed across the dimension.
 *
 * Breakdown
 *   Last dimension, or a pivot, stacks every bar. Pivot totals are left out so
 *   the parts are not added twice.
 *
 * Roles
 *   Change floats on the running total. Total and subtotal are drawn from zero
 *   and the running total jumps to that bar. A calculated total can be added
 *   after each group, after the whole chart, or both.
 */
(function () {
  "use strict";

  const PALETTE = [
    "#3EB0D5", "#B1399E", "#C2DD67", "#592EC2", "#4276BE", "#72D16D",
    "#FFD95F", "#B32F37", "#9174F0", "#E57947", "#75E2E2", "#FBB555",
  ];
  const FONT = 'Roboto, "Noto Sans", "Noto Sans JP", Helvetica, Arial, sans-serif';
  const NS = "http://www.w3.org/2000/svg";
  const TEXT = "#262D33";
  const MUTED = "#707781";
  const UP = "#1F9D55";
  const DOWN = "#D64545";
  const TOTAL = "#1F4E79";
  const SUBTOTAL = "#5B7C99";
  const CONNECTOR = "#9AA3AD";

  const SELECT_DEFAULTS = {
    br_steps: "auto",
    br_breakdown: "auto",
    br_total_mode: "auto",
    br_total_match: "Total",
    br_show_total: "auto",
    br_total_label: "Total",
    br_labels: "all",
    br_label_angle: "auto",
    br_sort: "data",
    br_sort_dir: "asc",
  };

  const CSS = `
    .br-root { font-family: ${FONT}; color: ${TEXT}; height: 100%; display: flex;
      flex-direction: column; position: relative; overflow: hidden; }
    .br-legend { display: flex; flex-wrap: wrap; gap: 4px 16px; padding: 6px 12px 2px;
      font-size: 12px; flex: 0 0 auto; }
    .br-legend-item { display: inline-flex; align-items: center; gap: 6px; color: ${MUTED};
      white-space: nowrap; }
    .br-swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; flex: 0 0 auto; }
    .br-scroll { flex: 1 1 auto; overflow-x: auto; overflow-y: hidden; }
    .br-chart { display: flex; align-items: flex-start; }
    .br-axis { position: sticky; left: 0; background: #fff; z-index: 2; flex: 0 0 auto; }
    .br-tip { position: absolute; pointer-events: none; background: ${TEXT}; color: #fff;
      font-size: 12px; padding: 6px 8px; border-radius: 4px; z-index: 5; display: none;
      white-space: nowrap; line-height: 1.5; max-width: 320px; }
    .br-tip b { font-weight: 600; }
    .br-empty { padding: 16px; color: ${MUTED}; font-size: 13px; }
  `;

  function el(tag, cls, parent, style) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (style) Object.assign(node.style, style);
    if (parent) parent.appendChild(node);
    return node;
  }

  function svgEl(tag, attrs, parent) {
    const node = document.createElementNS(NS, tag);
    for (const key in attrs) {
      if (attrs[key] != null) node.setAttribute(key, attrs[key]);
    }
    if (parent) parent.appendChild(node);
    return node;
  }

  let measureCtx = null;
  function textWidth(text, size, bold) {
    const value = text == null ? "" : String(text);
    if (typeof document !== "undefined") {
      try {
        if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d");
        if (measureCtx) {
          measureCtx.font = (bold ? "600 " : "") + size + "px " + FONT;
          return measureCtx.measureText(value).width;
        }
      } catch (err) { /* approximate below */ }
    }
    return value.length * size * 0.56;
  }

  function optKey(name) {
    return String(name == null ? "" : name).replace(/[^A-Za-z0-9_]/g, "_").slice(0, 80);
  }

  function roleKey(name) { return "br_role_" + optKey(name); }
  function labelKey(name) { return "br_label_" + optKey(name); }
  function segColorKey(label) { return "br_seg_" + optKey(label); }

  function cellText(cell) {
    if (!cell) return "";
    try {
      if (typeof window !== "undefined" && window.LookerCharts && LookerCharts.Utils && LookerCharts.Utils.textForCell) {
        return LookerCharts.Utils.textForCell(cell);
      }
    } catch (err) { /* use the raw cell */ }
    if (cell.rendered != null && cell.rendered !== "") return String(cell.rendered).replace(/<[^>]*>/g, "");
    if (cell.value == null || cell.value === "") return "∅";
    return String(cell.value);
  }

  function cellNumber(cell) {
    if (!cell || cell.value == null || cell.value === "") return null;
    const value = typeof cell.value === "number" ? cell.value : parseFloat(cell.value);
    return isFinite(value) ? value : null;
  }

  function cellLinks(cell) {
    return cell && Array.isArray(cell.links) ? cell.links : [];
  }

  function applyValueFormat(val, pattern) {
    if (val == null || isNaN(val)) return "";
    const fmt = String(pattern || "").trim();
    if (!fmt) return String(val);
    const sections = fmt.split(";");
    const isNeg = Number(val) < 0;
    const active = (isNeg && sections[1]) ? sections[1] : sections[0];
    const parenNeg = active.indexOf("(") >= 0 && active.indexOf(")") >= 0;
    let absVal = Math.abs(Number(val));
    const hasPct = /(^|[^\\])%/.test(active);
    if (hasPct) absVal *= 100;
    const literals = [];
    active.replace(/"([^"]*)"/g, function (_match, txt) { literals.push(txt); return _match; });
    const core = active.replace(/"[^"]*"/g, "").replace(/[()]/g, "").replace(/\\%/g, "%").replace(/%/g, "").trim();
    const currency = (core.match(/^([$£€])/) || [])[1] || "";
    const firstDigit = core.search(/[0#]/);
    const lastDigit = Math.max(core.lastIndexOf("0"), core.lastIndexOf("#"));
    let numPart = (firstDigit >= 0 && lastDigit >= firstDigit) ? core.slice(firstDigit, lastDigit + 1) : "";
    const scaleCommas = lastDigit >= 0 ? (((core.slice(lastDigit + 1).match(/^,+/) || [])[0]) || "") : "";
    numPart += scaleCommas;
    const dot = numPart.indexOf(".");
    const fracPattern = dot >= 0 ? numPart.slice(dot + 1) : "";
    const minFrac = (fracPattern.match(/0/g) || []).length;
    const maxFrac = fracPattern.length;
    const useGrouping = numPart.indexOf(",") >= 0;
    let trailingCommas = 0;
    let trimmed = numPart;
    while (trimmed.endsWith(",")) { trailingCommas += 1; trimmed = trimmed.slice(0, -1); }
    if (trailingCommas > 0) absVal /= Math.pow(1000, trailingCommas);
    const numText = absVal.toLocaleString(undefined, {
      minimumFractionDigits: minFrac,
      maximumFractionDigits: maxFrac,
      useGrouping: useGrouping,
    });
    let out = currency + numText + literals.join("");
    if (hasPct) out += "%";
    if (isNeg && !parenNeg) out = "-" + out;
    if (isNeg && parenNeg) out = "(" + out + ")";
    return out;
  }

  const FORMAT_PRESETS = {
    decimal_0: "#,##0", decimal_1: "#,##0.0", decimal_2: "#,##0.00",
    decimal_3: "#,##0.000", decimal_4: "#,##0.0000",
    percent_0: "#,##0%", percent_1: "#,##0.0%", percent_2: "#,##0.00%",
    usd_0: "$#,##0", usd: "$#,##0.00", id: "0",
  };

  function formatByField(value, field) {
    if (value == null || !isFinite(value)) return "";
    const preset = field && FORMAT_PRESETS[field.value_format_name];
    const pattern = (field && field.value_format) || preset || "";
    if (pattern) return applyValueFormat(value, pattern);
    const abs = Math.abs(value);
    const digits = Number.isInteger(value) || abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
    return value.toLocaleString(undefined, { maximumFractionDigits: digits });
  }

  function fieldKind(field) {
    if (!field) return "number";
    const name = field.value_format_name || "";
    if (/percent/i.test(name)) return "percent";
    if (/usd|eur|gbp/i.test(name)) return "currency";
    const fmt = field.value_format || "";
    if (/(^|[^\\])%/.test(fmt)) return "percent";
    if (/[$£€]/.test(fmt)) return "currency";
    return "number";
  }

  function kindWord(kind) {
    if (kind === "percent") return "a percent";
    if (kind === "currency") return "a currency";
    return "a number";
  }

  function measureLabel(measure, config) {
    const override = config && config[labelKey(measure.name)];
    if (override && String(override).trim()) return String(override).trim();
    const native = config && config.series_labels && config.series_labels[measure.name];
    if (native && String(native).trim()) return String(native).trim();
    return measure.label_short || measure.label || measure.name;
  }

  function dimLabel(row, dims) {
    if (!dims.length) return "";
    return dims.map(function (dim) {
      const text = cellText(row[dim.name]);
      return !text || text === "∅" ? "(blank)" : text;
    }).join(" · ");
  }

  function dimKey(row, dims) {
    return dims.map(function (dim) {
      const cell = row[dim.name];
      return cell && cell.value != null ? String(cell.value) : "";
    }).join("\u0001");
  }

  function pivotLabel(pivot, pivotFields) {
    if (!pivot) return "";
    if (pivot.is_total) return "Total";
    if (pivot.data && pivotFields && pivotFields.length) {
      const parts = [];
      pivotFields.forEach(function (field) {
        const text = cellText(pivot.data[field.name]);
        if (text && text !== "∅") parts.push(text);
      });
      if (parts.length) return parts.join(" – ");
    }
    const raw = pivot.label_short || pivot.label || pivot.key || "";
    return String(raw).split("|FIELD|")[0].trim() || String(pivot.key || "");
  }

  function measureCell(row, measureName, pivotKey) {
    const cell = row && row[measureName];
    if (!pivotKey) return cell || null;
    if (cell && typeof cell === "object" && Object.prototype.hasOwnProperty.call(cell, pivotKey)) {
      return cell[pivotKey];
    }
    return null;
  }

  function autoRoleFromLabel(label) {
    const text = String(label || "");
    if (/\bsub-?totals?\b/i.test(text)) return "subtotal";
    if (/\b(grand\s+)?totals?\b/i.test(text)) return "total";
    if (/\b(opening|closing)\b/i.test(text)) return "total";
    return null;
  }

  function resolveRole(label, index, count, explicit, totalMode, totalMatch) {
    if (explicit && explicit !== "auto") return explicit;
    if (totalMode === "none") return "delta";
    if (totalMode === "first" && index === 0) return "total";
    if (totalMode === "last" && index === count - 1) return "total";
    if (totalMode === "first_last" && (index === 0 || index === count - 1)) return "total";
    if (totalMode === "label") {
      const match = (totalMatch || "Total").trim();
      if (match && String(label || "").toLowerCase().indexOf(match.toLowerCase()) >= 0) {
        return autoRoleFromLabel(label) === "subtotal" ? "subtotal" : "total";
      }
      return "delta";
    }
    if (totalMode === "auto" || !totalMode) return autoRoleFromLabel(label) || "delta";
    return "delta";
  }

  function readFields(queryResponse, config) {
    const fields = (queryResponse && queryResponse.fields) || {};
    const hidden = new Set((config && config.hidden_fields) || []);
    const dims = (fields.dimension_like || fields.dimensions || []).filter(function (field) {
      return field && !hidden.has(field.name);
    });
    const listed = (fields.measure_like && fields.measure_like.length)
      ? fields.measure_like
      : (fields.measures || []).concat(fields.table_calculations || []);
    const measures = listed.filter(function (field) { return field && !hidden.has(field.name); });
    const pivotFields = fields.pivots || [];
    const allPivots = ((queryResponse && queryResponse.pivots) || []).filter(function (pivot) { return !!pivot; });
    const pivots = allPivots.filter(function (pivot) { return !pivot.is_total; });
    return { dims: dims, measures: measures, pivots: pivots, allPivots: allPivots, pivotFields: pivotFields };
  }

  // A pivoted measure cell is a map of pivot key -> cell. When the bar is not
  // stacked, use Looker's total column, or the sum of the parts.
  function plainCell(row, measureName, allPivots) {
    const cell = row && row[measureName];
    if (!cell || typeof cell !== "object") return null;
    const pivots = allPivots || [];
    const pivoted = pivots.length && pivots.some(function (pivot) {
      return Object.prototype.hasOwnProperty.call(cell, pivot.key);
    });
    if (!pivoted) return cell;
    const total = pivots.find(function (pivot) { return pivot.is_total && cell[pivot.key]; });
    if (total) return cell[total.key];
    let sum = 0;
    let links = [];
    let any = false;
    pivots.forEach(function (pivot) {
      if (pivot.is_total) return;
      const part = cell[pivot.key];
      const number = cellNumber(part);
      if (number != null) { sum += number; any = true; }
      links = links.concat(cellLinks(part));
    });
    return any ? { value: sum, links: links } : null;
  }

  function resolveStepsMode(config, dims, measures) {
    const choice = (config && config.br_steps) || "auto";
    if (choice === "dimension" || choice === "measure" || choice === "combined") return choice;
    if (!dims.length) return "measure";
    if (measures.length > 1) return "measure";
    return "dimension";
  }

  function resolveBreakdown(config, dims, stepsMode, pivots, measures) {
    const choice = (config && config.br_breakdown) || "auto";
    const lastOk = dims.length >= 2 &&
      (stepsMode === "dimension" || stepsMode === "measure" || stepsMode === "combined");
    const canStackMeasures = dims.length >= 1 && (measures || []).length >= 2;
    if (choice === "none") return "none";
    if (choice === "measures") return canStackMeasures ? "measures" : "none";
    if (choice === "pivot") return pivots.length ? "pivot" : "none";
    if (choice === "last_dimension") return lastOk ? "last_dimension" : "none";
    if (pivots.length) return "pivot";
    return "none";
  }

  function segmentFromCell(cell, field, key, label) {
    const number = cellNumber(cell);
    const value = number == null ? 0 : number;
    let formatted = formatByField(value, field);
    if (number != null) {
      const text = cellText(cell);
      if (text && text !== "∅") formatted = text;
    }
    return {
      key: key,
      label: label,
      value: value,
      formatted: formatted,
      color: null,
      links: cellLinks(cell).slice(),
      aggregated: false,
    };
  }

  function mergeSegment(bucket, segment) {
    const found = bucket.find(function (item) { return item.key === segment.key; });
    if (!found) {
      bucket.push(Object.assign({}, segment, { links: segment.links.slice() }));
      return;
    }
    found.value += segment.value;
    found.aggregated = true;
    found.formatted = null;
    if (segment.links.length) found.links = found.links.concat(segment.links);
  }

  function finishSegments(segments, field) {
    segments.forEach(function (segment) {
      if (segment.aggregated || !segment.formatted) segment.formatted = formatByField(segment.value, field);
    });
  }

  function blankModel(meta, error) {
    return {
      error: error,
      stepsMode: meta.stepsMode,
      breakdown: meta.breakdown,
      measures: meta.measures,
      dims: meta.dims,
      groups: [],
      seriesLegend: [],
      formatField: meta.formatField || null,
    };
  }

  function paintSeries(groups, config) {
    const seen = [];
    groups.forEach(function (group) {
      group.steps.forEach(function (step) {
        step.segments.forEach(function (segment) {
          if (segment.key == null) return;
          if (!seen.some(function (item) { return item.key === segment.key; })) {
            seen.push({ key: segment.key, label: segment.label });
          }
        });
      });
    });
    const legend = seen.map(function (item, index) {
      const fallback = (config.series_colors && (config.series_colors[item.key] || config.series_colors[item.label])) ||
        PALETTE[index % PALETTE.length];
      const stored = config[segColorKey(item.label)];
      const color = stored || fallback;
      if (!stored) config[segColorKey(item.label)] = color;
      return { key: item.key, label: item.label, color: color };
    });
    const byKey = {};
    legend.forEach(function (item) { byKey[item.key] = item.color; });
    groups.forEach(function (group) {
      group.steps.forEach(function (step) {
        step.segments.forEach(function (segment) {
          if (segment.key != null) segment.color = byKey[segment.key];
        });
      });
    });
    return legend;
  }

  function compareText(a, b, dir) {
    const n = String(a || "").localeCompare(String(b || ""), undefined, { numeric: true, sensitivity: "base" });
    return dir === "desc" ? -n : n;
  }

  function compareNum(a, b, dir) {
    if (a === b) return 0;
    return dir === "desc" ? b - a : a - b;
  }

  function isValueSort(sort) {
    return sort === "value" || sort === "absolute";
  }

  function sortRank(sort, value) {
    return sort === "absolute" ? Math.abs(value) : value;
  }

  function stepNet(step) {
    return (step.segments || []).reduce(function (sum, segment) {
      return sum + (Number(segment.value) || 0);
    }, 0);
  }

  function isBookendRole(role) {
    return role === "total" || role === "subtotal";
  }

  function sortSegments(step, sort, dir) {
    if (!step.segments || step.segments.length < 2 || sort === "data") return;
    const indexed = step.segments.map(function (segment, index) { return { segment: segment, index: index }; });
    const byValue = isValueSort(sort) || sort === "dimension_value";
    indexed.sort(function (a, b) {
      const diff = byValue
        ? compareNum(sortRank(sort, a.segment.value), sortRank(sort, b.segment.value), dir)
        : compareText(a.segment.label, b.segment.label, dir);
      return diff || a.index - b.index;
    });
    step.segments = indexed.map(function (item) { return item.segment; });
  }

  function sortDeltaSteps(steps, sort, dir) {
    const out = [];
    let run = [];
    function flush() {
      if (!run.length) return;
      const indexed = run.map(function (step, index) { return { step: step, index: index }; });
      indexed.sort(function (a, b) {
        let diff = 0;
        if (isValueSort(sort)) diff = compareNum(sortRank(sort, stepNet(a.step)), sortRank(sort, stepNet(b.step)), dir);
        else if (sort === "measure") diff = compareText(a.step.measureLabel || a.step.label, b.step.measureLabel || b.step.label, dir);
        else if (sort === "dimension") diff = compareText(a.step.dimLabel || a.step.label, b.step.dimLabel || a.step.label, dir);
        else if (sort === "dimension_value") {
          diff = compareText(a.step.dimLabel || a.step.label, b.step.dimLabel || a.step.label, dir) ||
            compareNum(stepNet(a.step), stepNet(b.step), dir);
        }
        return diff || a.index - b.index;
      });
      indexed.forEach(function (item) { out.push(item.step); });
      run = [];
    }
    steps.forEach(function (step) {
      if (isBookendRole(step.role)) {
        flush();
        out.push(step);
      } else {
        run.push(step);
      }
    });
    flush();
    return out;
  }

  function groupNet(group) {
    const deltas = group.steps.filter(function (step) { return !isBookendRole(step.role); });
    const source = deltas.length ? deltas : group.steps;
    return source.reduce(function (sum, step) { return sum + stepNet(step); }, 0);
  }

  function mapRuns(groups, onRun) {
    const out = [];
    let run = [];
    function flush() {
      if (run.length) onRun(run).forEach(function (group) { out.push(group); });
      run = [];
    }
    groups.forEach(function (group) {
      if (group.pinned) {
        flush();
        out.push(group);
      } else {
        run.push(group);
      }
    });
    flush();
    return out;
  }

  function sortGroupsInRun(run, sort, dir) {
    if (sort === "measure" || sort === "dimension_value") {
      // Dimension name is the group order. Value only reorders bars inside the group.
      if (sort === "measure") return run.slice();
    }
    const indexed = run.map(function (group, index) { return { group: group, index: index }; });
    indexed.sort(function (a, b) {
      const diff = isValueSort(sort)
        ? compareNum(sortRank(sort, groupNet(a.group)), sortRank(sort, groupNet(b.group)), dir)
        : compareText(a.group.label, b.group.label, dir);
      return diff || a.index - b.index;
    });
    return indexed.map(function (item) { return item.group; });
  }

  function transposeRun(run, dir) {
    const measureCount = run.reduce(function (max, group) { return Math.max(max, group.steps.length); }, 0);
    const order = [];
    for (let i = 0; i < measureCount; i++) order.push(i);
    if (dir === "desc") order.reverse();
    return order.map(function (measureIndex) {
      const sample = run[0].steps[measureIndex];
      const dims = run.map(function (group, index) { return { group: group, index: index }; });
      dims.sort(function (a, b) {
        return compareText(a.group.label, b.group.label, dir) || a.index - b.index;
      });
      return {
        label: (sample && (sample.measureLabel || sample.label)) || "",
        pinned: false,
        singleWalk: true,
        steps: dims.map(function (item) {
          const step = item.group.steps[measureIndex];
          if (!step) return null;
          return Object.assign({}, step, {
            label: item.group.label || step.dimLabel || step.label,
            axisLabel: "",
          });
        }).filter(Boolean),
      };
    });
  }

  function flattenRun(run, sort, dir) {
    const steps = [];
    run.forEach(function (group) {
      group.steps.forEach(function (step) {
        let label = step.label;
        if (group.label && step.measureLabel && label.indexOf(group.label + " · ") !== 0) {
          label = group.label + " · " + step.measureLabel;
        }
        steps.push(Object.assign({}, step, { label: label, axisLabel: "" }));
      });
    });
    const indexed = steps.map(function (step, index) { return { step: step, index: index }; });
    indexed.sort(function (a, b) {
      return compareNum(sortRank(sort, stepNet(a.step)), sortRank(sort, stepNet(b.step)), dir) || a.index - b.index;
    });
    return [{
      label: null,
      pinned: false,
      singleWalk: true,
      steps: indexed.map(function (item) { return item.step; }),
    }];
  }

  function sortBridge(groups, config) {
    const sort = (config && config.br_sort) || "data";
    const dir = (config && config.br_sort_dir) === "desc" ? "desc" : "asc";
    if (sort === "data") return groups;
    groups.forEach(function (group) {
      group.steps.forEach(function (step) { sortSegments(step, sort, dir); });
    });
    const combined = groups.some(function (group) { return group.singleWalk; });
    let next = groups;
    if (combined && sort === "measure") {
      next = mapRuns(groups, function (run) { return transposeRun(run, dir); });
    } else if (combined && isValueSort(sort)) {
      next = mapRuns(groups, function (run) { return flattenRun(run, sort, dir); });
    } else {
      next = mapRuns(groups, function (run) { return sortGroupsInRun(run, sort, dir); });
      next.forEach(function (group) {
        const byMeasure = group.steps.some(function (step) { return step.measureLabel; });
        let key = sort;
        if (sort === "dimension" && byMeasure) return;
        if (sort === "dimension_value" && byMeasure) key = "value";
        if (sort === "dimension" && !byMeasure) key = "dimension";
        if (sort === "dimension_value" && !byMeasure) key = "dimension_value";
        if (sort === "measure" && !byMeasure) key = "value";
        if (isValueSort(sort)) key = sort;
        group.steps = sortDeltaSteps(group.steps, key, dir);
      });
    }
    return next;
  }

  function buildModel(data, queryResponse, config) {
    config = config || {};
    const parsed = readFields(queryResponse, config);
    const dims = parsed.dims;
    const measures = parsed.measures;
    const pivots = parsed.pivots;
    const stepsMode = resolveStepsMode(config, dims, measures);
    const breakdown = resolveBreakdown(config, dims, stepsMode, pivots, measures);
    const meta = {
      stepsMode: stepsMode,
      breakdown: breakdown,
      measures: measures,
      dims: dims,
      formatField: measures[0] || null,
    };

    if (!data || !data.length) {
      return blankModel(meta, { title: "No results", message: "This query returned no rows." });
    }
    if (!measures.length) {
      return blankModel(meta, { title: "No measures", message: "Add at least one measure or table calculation." });
    }
    if (stepsMode === "dimension" && !dims.length) {
      return blankModel(meta, {
        title: "No dimension",
        message: "Add a dimension, or set Steps to one bar per measure.",
      });
    }

    const totalMode = config.br_total_mode || "auto";
    const totalMatch = config.br_total_match || "Total";
    const valueField = measures.find(function (measure) { return measure.name === config.br_value_measure; }) || measures[0];

    let stepMeasures = measures;
    if (stepsMode === "measure" || stepsMode === "combined" || breakdown === "measures") {
      stepMeasures = measures.filter(function (measure) {
        return (config[roleKey(measure.name)] || "auto") !== "hidden";
      });
      if (!stepMeasures.length) {
        return blankModel(meta, {
          title: "All measures are hidden",
          message: "Set a measure role to Change, Total, or Subtotal.",
        });
      }
      const kinds = {};
      stepMeasures.forEach(function (measure) { kinds[fieldKind(measure)] = measureLabel(measure, config); });
      const kindNames = Object.keys(kinds);
      if (kindNames.length > 1) {
        return blankModel(meta, {
          title: "Measures use different units",
          message: kindNames.map(function (kind) { return kinds[kind] + " is " + kindWord(kind); }).join(", ") +
            ". A bridge needs one shared unit. Give the measures the same format, or plot a single measure with one bar per row.",
        });
      }
    }

    function rolesFor(labels) {
      return labels.map(function (label, index) {
        return resolveRole(label, index, labels.length, null, totalMode, totalMatch);
      });
    }

    const measureRoles = stepMeasures.map(function (measure, index) {
      return resolveRole(
        measureLabel(measure, config),
        index,
        stepMeasures.length,
        config[roleKey(measure.name)] || "auto",
        totalMode,
        totalMatch
      );
    });

    function measureStep(measure, index, segments) {
      const name = measureLabel(measure, config);
      return {
        label: name,
        measureLabel: name,
        role: measureRoles[index],
        field: measure,
        calculated: false,
        segments: segments,
      };
    }

    const allPivots = parsed.allPivots;
    function valueCell(row, measureName) {
      return plainCell(row, measureName, allPivots);
    }

    const pivotMeta = pivots.map(function (pivot) {
      return { key: pivot.key, label: pivotLabel(pivot, parsed.pivotFields) };
    });

    let groups = [];

    function bucketRows(rows, keyDims) {
      const buckets = [];
      const byKey = new Map();
      rows.forEach(function (row) {
        const key = keyDims.length ? dimKey(row, keyDims) : "";
        if (!byKey.has(key)) {
          const bucket = { key: key, label: keyDims.length ? dimLabel(row, keyDims) : null, rows: [] };
          byKey.set(key, bucket);
          buckets.push(bucket);
        }
        byKey.get(key).rows.push(row);
      });
      return buckets;
    }

    function segmentsFor(measure, rows, breakDim) {
      if (breakdown === "pivot") {
        const segments = [];
        pivotMeta.forEach(function (pivot) {
          rows.forEach(function (row) {
            mergeSegment(segments, segmentFromCell(
              measureCell(row, measure.name, pivot.key), measure, pivot.key, pivot.label
            ));
          });
        });
        finishSegments(segments, measure);
        return segments;
      }
      if (breakDim) {
        const segments = [];
        rows.forEach(function (row) {
          mergeSegment(segments, segmentFromCell(
            valueCell(row, measure.name), measure, dimKey(row, [breakDim]), dimLabel(row, [breakDim])
          ));
        });
        finishSegments(segments, measure);
        return segments;
      }
      if (rows.length === 1) {
        return [segmentFromCell(valueCell(rows[0], measure.name), measure, null, measureLabel(measure, config))];
      }
      const segment = segmentFromCell(null, measure, null, measureLabel(measure, config));
      rows.forEach(function (row) {
        const cell = valueCell(row, measure.name);
        segment.value += cellNumber(cell) || 0;
        segment.links = segment.links.concat(cellLinks(cell));
        segment.aggregated = true;
      });
      finishSegments([segment], measure);
      return [segment];
    }

    if (stepsMode === "combined" || breakdown === "measures") {
      const categoryDims = breakdown === "last_dimension" ? dims.slice(0, -1) : dims;
      const breakDim = breakdown === "last_dimension" ? dims[dims.length - 1] : null;
      const buckets = bucketRows(data, categoryDims);
      const runs = [];
      stepMeasures.forEach(function (measure, index) {
        const bookend = isBookendRole(measureRoles[index]);
        const last = runs[runs.length - 1];
        if (!last || last.bookend !== bookend) runs.push({ bookend: bookend, items: [] });
        runs[runs.length - 1].items.push({ measure: measure, index: index });
      });
      runs.forEach(function (run) {
        if (run.bookend) {
          groups.push({
            label: null,
            pinned: true,
            singleWalk: true,
            steps: run.items.map(function (item) {
              return measureStep(item.measure, item.index, segmentsFor(item.measure, data, breakDim));
            }),
          });
          return;
        }
        const source = categoryDims.length ? buckets : [{ label: null, rows: data }];
        source.forEach(function (bucket) {
          if (breakdown === "measures" && run.items.length > 1) {
            const segments = run.items.map(function (item) {
              const parts = segmentsFor(item.measure, bucket.rows, null);
              const part = parts[0] || { value: 0, formatted: formatByField(0, item.measure), links: [] };
              return {
                key: item.measure.name,
                label: measureLabel(item.measure, config),
                value: part.value,
                formatted: part.formatted,
                color: null,
                links: part.links || [],
              };
            });
            groups.push({
              label: bucket.label,
              pinned: false,
              singleWalk: true,
              steps: [{
                label: bucket.label || "Changes",
                dimLabel: bucket.label,
                role: "delta",
                field: run.items[0].measure,
                calculated: false,
                segments: segments,
              }],
            });
            return;
          }
          groups.push({
            label: bucket.label,
            pinned: false,
            singleWalk: true,
            steps: run.items.map(function (item) {
              const step = measureStep(item.measure, item.index, segmentsFor(item.measure, bucket.rows, breakDim));
              step.dimLabel = bucket.label;
              if (bucket.label) {
                step.label = bucket.label + " · " + step.measureLabel;
                step.axisLabel = step.measureLabel;
              }
              return step;
            }),
          });
        });
      });
    } else if (stepsMode === "measure" && breakdown === "none") {
      if (!dims.length) {
        groups = [{
          label: null,
          steps: stepMeasures.map(function (measure, index) {
            const segment = segmentFromCell(null, measure, null, measureLabel(measure, config));
            data.forEach(function (row) {
              const cell = valueCell(row, measure.name);
              segment.value += cellNumber(cell) || 0;
              segment.links = segment.links.concat(cellLinks(cell));
              segment.aggregated = data.length > 1;
            });
            if (data.length === 1) {
              const only = segmentFromCell(valueCell(data[0], measure.name), measure, null, segment.label);
              return measureStep(measure, index, [only]);
            }
            finishSegments([segment], measure);
            return measureStep(measure, index, [segment]);
          }),
        }];
      } else {
        groups = data.map(function (row) {
          return {
            label: dimLabel(row, dims),
            steps: stepMeasures.map(function (measure, index) {
              const segment = segmentFromCell(valueCell(row, measure.name), measure, null, measureLabel(measure, config));
              return measureStep(measure, index, [segment]);
            }),
          };
        });
      }
    } else if (stepsMode === "measure" && breakdown === "pivot") {
      const rowGroups = dims.length ? data.map(function (row) { return { label: dimLabel(row, dims), rows: [row] }; }) : [{ label: null, rows: data }];
      groups = rowGroups.map(function (bucket) {
        return {
          label: bucket.label,
          steps: stepMeasures.map(function (measure, index) {
            const segments = [];
            pivotMeta.forEach(function (pivot) {
              bucket.rows.forEach(function (row) {
                mergeSegment(segments, segmentFromCell(
                  measureCell(row, measure.name, pivot.key), measure, pivot.key, pivot.label
                ));
              });
            });
            finishSegments(segments, measure);
            return measureStep(measure, index, segments);
          }),
        };
      });
    } else if (stepsMode === "measure" && breakdown === "last_dimension") {
      const breakDim = dims[dims.length - 1];
      const groupDims = dims.slice(0, -1);
      const buckets = [];
      const byKey = new Map();
      data.forEach(function (row) {
        const key = dimKey(row, groupDims);
        if (!byKey.has(key)) {
          const bucket = { key: key, label: groupDims.length ? dimLabel(row, groupDims) : null, rows: [] };
          byKey.set(key, bucket);
          buckets.push(bucket);
        }
        byKey.get(key).rows.push(row);
      });
      groups = buckets.map(function (bucket) {
        return {
          label: bucket.label,
          steps: stepMeasures.map(function (measure, index) {
            const segments = [];
            bucket.rows.forEach(function (row) {
              const key = dimKey(row, [breakDim]);
              const label = dimLabel(row, [breakDim]);
              mergeSegment(segments, segmentFromCell(valueCell(row, measure.name), measure, key, label));
            });
            finishSegments(segments, measure);
            return measureStep(measure, index, segments);
          }),
        };
      });
    } else if (stepsMode === "dimension" && breakdown === "pivot") {
      const labels = data.map(function (row) { return dimLabel(row, dims); });
      const rowRoles = rolesFor(labels);
      groups = [{
        label: null,
        steps: data.map(function (row, index) {
          const segments = pivotMeta.map(function (pivot) {
            return segmentFromCell(measureCell(row, valueField.name, pivot.key), valueField, pivot.key, pivot.label);
          });
          finishSegments(segments, valueField);
          return {
            label: labels[index],
            role: rowRoles[index],
            field: valueField,
            calculated: false,
            segments: segments,
          };
        }),
      }];
    } else if (stepsMode === "dimension" && breakdown === "last_dimension") {
      const breakDim = dims[dims.length - 1];
      const stepDims = dims.slice(0, -1);
      const buckets = [];
      const byKey = new Map();
      data.forEach(function (row) {
        const key = dimKey(row, stepDims);
        if (!byKey.has(key)) {
          const bucket = { key: key, label: dimLabel(row, stepDims), rows: [] };
          byKey.set(key, bucket);
          buckets.push(bucket);
        }
        byKey.get(key).rows.push(row);
      });
      const labels = buckets.map(function (bucket) { return bucket.label; });
      const stepRoles = rolesFor(labels);
      groups = [{
        label: null,
        steps: buckets.map(function (bucket, index) {
          const segments = [];
          bucket.rows.forEach(function (row) {
            mergeSegment(segments, segmentFromCell(
              valueCell(row, valueField.name),
              valueField,
              dimKey(row, [breakDim]),
              dimLabel(row, [breakDim])
            ));
          });
          finishSegments(segments, valueField);
          return {
            label: bucket.label,
            role: stepRoles[index],
            field: valueField,
            calculated: false,
            segments: segments,
          };
        }),
      }];
    } else {
      const labels = data.map(function (row) { return dimLabel(row, dims); });
      const rowRoles = rolesFor(labels);
      groups = [{
        label: null,
        steps: data.map(function (row, index) {
          return {
            label: labels[index],
            role: rowRoles[index],
            field: valueField,
            calculated: false,
            segments: [segmentFromCell(valueCell(row, valueField.name), valueField, null, labels[index])],
          };
        }),
      }];
    }

    groups = groups.filter(function (group) { return group.steps && group.steps.length; });
    groups = sortBridge(groups, config);
    if (!groups.length) {
      return blankModel(meta, { title: "Nothing to draw", message: "The query has no bars to plot." });
    }

    meta.formatField = (stepsMode === "dimension" && breakdown !== "measures") ? valueField : stepMeasures[0];
    const seriesLegend = paintSeries(groups, config);
    return {
      error: null,
      stepsMode: stepsMode,
      breakdown: breakdown,
      measures: measures,
      dims: dims,
      groups: groups,
      seriesLegend: seriesLegend,
      formatField: meta.formatField,
    };
  }

  function cloneGroups(groups) {
    return groups.map(function (group) {
      return {
        label: group.label,
        syntheticEnd: group.syntheticEnd || false,
        pinned: !!group.pinned,
        singleWalk: !!group.singleWalk,
        steps: group.steps.map(function (step) {
          return {
            label: step.label,
            axisLabel: step.axisLabel || "",
            measureLabel: step.measureLabel || "",
            dimLabel: step.dimLabel || "",
            role: step.role,
            field: step.field,
            calculated: !!step.calculated,
            segments: (step.segments || []).map(function (segment) {
              return {
                key: segment.key,
                label: segment.label,
                value: segment.value,
                formatted: segment.formatted,
                color: segment.color,
                links: segment.links || [],
              };
            }),
          };
        }),
      };
    });
  }

  function groupEndsWithTotal(group) {
    const steps = group.steps || [];
    if (!steps.length) return true;
    const role = steps[steps.length - 1].role;
    return role === "total" || role === "subtotal";
  }

  function resolveShowTotal(groups, mode) {
    if (mode === "off" || mode === "end" || mode === "group" || mode === "both") return mode;
    if (groups.some(function (group) { return group.singleWalk; })) {
      const last = groups[groups.length - 1];
      return last && groupEndsWithTotal(last) ? "off" : "end";
    }
    if (groups.length && groups.every(groupEndsWithTotal)) return "off";
    if (groups.length > 1) return "group";
    return "end";
  }

  function placeStep(step, running) {
    const segments = step.segments || [];
    let net = 0;
    segments.forEach(function (segment) { net += Number(segment.value) || 0; });
    // Totals are anchored at zero. A change floats on the running total.
    // Segments are applied in order, so the bar ends where the connector leaves
    // and a decrease takes the top off the increase beneath it.
    const origin = (step.role === "total" || step.role === "subtotal") ? 0 : running;
    let cursor = origin;
    segments.forEach(function (segment) {
      const value = Number(segment.value) || 0;
      segment.y0 = cursor;
      segment.y1 = cursor + value;
      cursor += value;
    });
    step.baseline = origin;
    step.runningAfter = origin + net;
    step.net = net;
    const ys = [step.baseline, step.runningAfter];
    segments.forEach(function (segment) { ys.push(segment.y0, segment.y1); });
    step.yHigh = Math.max.apply(null, ys);
    step.yLow = Math.min.apply(null, ys);
  }

  function layoutModel(model, settings) {
    settings = settings || {};
    const formatValue = settings.formatValue || function (value, field) { return formatByField(value, field); };
    const totalLabel = (settings.totalLabel && String(settings.totalLabel).trim()) || "Total";
    const groups = cloneGroups(model.groups || []);
    const multiple = groups.length > 1;
    const restart = !!settings.restart && multiple;
    const mode = resolveShowTotal(groups, settings.showTotal || "auto");

    if (mode === "group" || mode === "both") {
      groups.forEach(function (group) {
        group.steps.push({
          label: totalLabel,
          role: "total",
          field: model.formatField,
          calculated: true,
          segments: [],
        });
      });
    }

    let running = 0;
    let sumEnds = 0;
    groups.forEach(function (group, groupIndex) {
      if (restart && groupIndex > 0) running = 0;
      group.steps.forEach(function (step, stepIndex) {
        step.levelBefore = running;
        step.breakBefore = restart && groupIndex > 0 && stepIndex === 0;
        if (step.calculated) {
          step.segments = [{
            key: null,
            label: step.label,
            value: running,
            formatted: formatValue(running, step.field),
            color: null,
            links: [],
          }];
        }
        placeStep(step, running);
        step.valueText = (step.segments.length === 1 && step.segments[0].formatted)
          ? step.segments[0].formatted
          : formatValue(step.net, step.field);
        step.runningText = formatValue(step.runningAfter, step.field);
        running = step.runningAfter;
      });
      sumEnds += running;
    });

    if (mode === "end" || mode === "both") {
      const value = restart ? sumEnds : running;
      const step = {
        label: totalLabel,
        role: "total",
        field: model.formatField,
        calculated: true,
        levelBefore: value,
        // A restarted walk has no single level to connect from. A continuous
        // walk does: the line meets the top of this total.
        breakBefore: !!restart,
        segments: [{
          key: null,
          label: totalLabel,
          value: value,
          formatted: formatValue(value, model.formatField),
          color: null,
          links: [],
        }],
      };
      placeStep(step, 0);
      step.valueText = step.segments[0].formatted;
      step.runningText = formatValue(step.runningAfter, step.field);
      groups.push({ label: null, syntheticEnd: true, steps: [step] });
    }

    return { groups: groups, showTotal: mode, restart: restart };
  }

  function niceNum(range, round) {
    if (!(range > 0)) return 1;
    const exp = Math.floor(Math.log10(range));
    const fraction = range / Math.pow(10, exp);
    let nice;
    if (round) nice = fraction < 1.5 ? 1 : fraction < 3 ? 2 : fraction < 7 ? 5 : 10;
    else nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
    return nice * Math.pow(10, exp);
  }

  function buildScale(dataMin, dataMax, userMin, userMax) {
    let min = userMin != null ? userMin : dataMin;
    let max = userMax != null ? userMax : dataMax;
    if (!(max > min)) {
      if (max === 0) max = 1;
      else if (max > 0) min = userMin != null ? min : 0;
      else max = userMax != null ? max : 0;
    }
    if (!(max > min)) max = min + 1;
    const step = niceNum(niceNum(max - min, false) / 4, true) || 1;
    if (userMin == null) min = Math.floor(min / step) * step;
    if (userMax == null) max = Math.ceil(max / step) * step;
    if (!(max > min)) max = min + step;
    const ticks = [];
    for (let value = Math.ceil(min / step - 1e-9) * step; value <= max + step * 1e-6; value += step) {
      ticks.push(Math.abs(value) < step * 1e-9 ? 0 : value);
    }
    return { min: min, max: max, step: step, ticks: ticks };
  }

  function formatTick(value, kind, step) {
    if (kind === "percent") {
      const digits = step < 0.01 ? 1 : 0;
      return (value * 100).toFixed(digits) + "%";
    }
    const prefix = kind === "currency" ? "$" : "";
    const sign = value < 0 ? "-" : "";
    const abs = Math.abs(value);
    const trim = function (number) { return parseFloat(number.toFixed(1)).toString(); };
    if (abs >= 1e9) return sign + prefix + trim(abs / 1e9) + "B";
    if (abs >= 1e6) return sign + prefix + trim(abs / 1e6) + "M";
    if (abs >= 1e4) return sign + prefix + trim(abs / 1e3) + "K";
    const digits = step >= 1 ? 0 : Math.min(4, Math.ceil(-Math.log10(step)));
    return sign + prefix + abs.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  function parseNum(value) {
    if (value == null || value === "") return null;
    const number = parseFloat(value);
    return isFinite(number) ? number : null;
  }

  function isLight(hex) {
    const match = /^#?([0-9a-f]{6})$/i.exec(hex || "");
    if (!match) return false;
    const n = parseInt(match[1], 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    return 0.299 * r + 0.587 * g + 0.114 * b > 170;
  }

  function segmentColor(step, segment, config) {
    if (segment.color) return segment.color;
    if (step.role === "subtotal") return config.br_subtotal_color || SUBTOTAL;
    if (step.role === "total") return config.br_total_color || TOTAL;
    return (Number(segment.value) || 0) >= 0 ? (config.br_up_color || UP) : (config.br_down_color || DOWN);
  }

  function legendItems(groups, model, config) {
    if (model.seriesLegend && model.seriesLegend.length) {
      const items = model.seriesLegend.map(function (item) { return { label: item.label, color: item.color }; });
      const needsTotal = groups.some(function (group) {
        return group.steps.some(function (step) {
          return (step.role === "total" || step.role === "subtotal") && step.segments.every(function (segment) { return !segment.color; });
        });
      });
      if (needsTotal) items.push({ label: config.br_total_label || "Total", color: config.br_total_color || TOTAL });
      return items;
    }
    let up = false;
    let down = false;
    let total = false;
    let subtotal = false;
    groups.forEach(function (group) {
      group.steps.forEach(function (step) {
        if (step.role === "total") total = true;
        else if (step.role === "subtotal") subtotal = true;
        else if (step.net < 0) down = true;
        else if (step.net > 0) up = true;
      });
    });
    const items = [];
    if (up) items.push({ label: "Increase", color: config.br_up_color || UP });
    if (down) items.push({ label: "Decrease", color: config.br_down_color || DOWN });
    if (total) items.push({ label: "Total", color: config.br_total_color || TOTAL });
    if (subtotal) items.push({ label: "Subtotal", color: config.br_subtotal_color || SUBTOTAL });
    return items;
  }

  function chooseAngle(labels, colWidth, fontSize, preference) {
    if (preference === "flat") return 0;
    if (preference === "angled") return 45;
    if (preference === "vertical") return 90;
    const widest = labels.reduce(function (max, label) { return Math.max(max, textWidth(label, fontSize)); }, 0);
    if (widest <= colWidth - 8) return 0;
    if (widest <= 160) return 45;
    return 90;
  }

  function angleHeight(labels, angle, fontSize) {
    const widest = labels.reduce(function (max, label) { return Math.max(max, textWidth(label, fontSize)); }, 0);
    if (angle === 0) return fontSize + 12;
    if (angle === 90) return Math.min(widest, 180) + 12;
    return Math.ceil(Math.min(widest, 180) * Math.sin(Math.PI / 4)) + 14;
  }

  function baseOptions() {
    return {
      br_steps: {
        section: "Data", order: 1, type: "string", display: "select", label: "Steps", default: "auto",
        values: [
          { Auto: "auto" },
          { "One bar per row": "dimension" },
          { "One bar per measure": "measure" },
          { "Opening, then each dimension, then closing": "combined" },
        ],
      },
      br_breakdown: {
        section: "Data", order: 2, type: "string", display: "select", label: "Stack bars by", default: "auto",
        values: [
          { Auto: "auto" },
          { None: "none" },
          { "Last dimension": "last_dimension" },
          { Pivot: "pivot" },
          { "Change measures": "measures" },
        ],
      },
      br_value_measure: {
        section: "Data", order: 3, type: "string", display: "select", label: "Value measure",
        default: "", values: [],
      },
      br_total_mode: {
        section: "Data", order: 4, type: "string", display: "select", label: "Which bars are totals", default: "auto",
        values: [
          { "Auto (label says Total)": "auto" },
          { "All bars are changes": "none" },
          { "First bar is a total": "first" },
          { "Last bar is a total": "last" },
          { "First and last are totals": "first_last" },
          { "Label contains…": "label" },
        ],
      },
      br_total_match: {
        section: "Data", order: 5, type: "string", label: "Total label contains", default: "Total",
      },
      br_restart: {
        section: "Data", order: 6, type: "boolean", label: "Restart each group at zero", default: false,
      },
      br_sort: {
        section: "Data", order: 7, type: "string", display: "select", label: "Sort", default: "data",
        values: [
          { "Data order": "data" },
          { Dimension: "dimension" },
          { "Dimension, then value": "dimension_value" },
          { Measure: "measure" },
          { Value: "value" },
          { "Absolute value": "absolute" },
        ],
      },
      br_sort_dir: {
        section: "Data", order: 8, type: "string", display: "select", label: "Sort direction", default: "asc",
        values: [{ Ascending: "asc" }, { Descending: "desc" }],
      },
      br_show_total: {
        section: "Plot", order: 1, type: "string", display: "select", label: "Calculated total", default: "auto",
        values: [
          { Auto: "auto" },
          { Off: "off" },
          { "After each group": "group" },
          { "After the chart": "end" },
          { "After each group and the chart": "both" },
        ],
      },
      br_total_label: {
        section: "Plot", order: 2, type: "string", label: "Calculated total label", default: "Total",
      },
      br_labels: {
        section: "Plot", order: 3, type: "string", display: "select", label: "Value labels", default: "all",
        values: [{ "All bars": "all" }, { "Totals only": "totals" }, { Off: "off" }],
      },
      br_connectors: {
        section: "Plot", order: 4, type: "boolean", label: "Connector lines", default: true,
      },
      br_hide_legend: {
        section: "Plot", order: 5, type: "boolean", label: "Hide legend", default: false,
      },
      br_y_grid: { section: "Y", order: 1, type: "boolean", label: "Gridlines", default: true },
      br_y_labels: { section: "Y", order: 2, type: "boolean", label: "Show axis values", default: true },
      br_y_min: { section: "Y", order: 3, type: "string", label: "Min", placeholder: "Auto", display_size: "half" },
      br_y_max: { section: "Y", order: 4, type: "string", label: "Max", placeholder: "Auto", display_size: "half" },
      br_label_angle: {
        section: "X", order: 1, type: "string", display: "select", label: "Label angle", default: "auto",
        values: [{ Auto: "auto" }, { Horizontal: "flat" }, { Angled: "angled" }, { Vertical: "vertical" }],
      },
      br_group_labels: { section: "X", order: 2, type: "boolean", label: "Show group labels", default: true },
      br_up_color: { section: "Colors", order: 1, type: "string", display: "color", label: "Increase", default: UP },
      br_down_color: { section: "Colors", order: 2, type: "string", display: "color", label: "Decrease", default: DOWN },
      br_total_color: { section: "Colors", order: 3, type: "string", display: "color", label: "Total", default: TOTAL },
      br_subtotal_color: { section: "Colors", order: 4, type: "string", display: "color", label: "Subtotal", default: SUBTOTAL },
    };
  }

  function ensureConfig(config, measures) {
    Object.keys(SELECT_DEFAULTS).forEach(function (key) {
      if (config[key] == null || config[key] === "") config[key] = SELECT_DEFAULTS[key];
    });
    if (config.br_restart == null) config.br_restart = false;
    if (config.br_connectors == null) config.br_connectors = true;
    if (config.br_hide_legend == null) config.br_hide_legend = false;
    if (config.br_y_grid == null) config.br_y_grid = true;
    if (config.br_y_labels == null) config.br_y_labels = true;
    if (config.br_group_labels == null) config.br_group_labels = true;
    if (!config.br_up_color) config.br_up_color = UP;
    if (!config.br_down_color) config.br_down_color = DOWN;
    if (!config.br_total_color) config.br_total_color = TOTAL;
    if (!config.br_subtotal_color) config.br_subtotal_color = SUBTOTAL;
    if (!config.br_value_measure && measures[0]) config.br_value_measure = measures[0].name;
    measures.forEach(function (measure) {
      const key = roleKey(measure.name);
      if (!config[key]) config[key] = "auto";
    });
  }

  function optionSchema(config, model) {
    const options = baseOptions();
    options.br_value_measure.values = model.measures.map(function (measure) {
      const entry = {};
      entry[measure.label_short || measure.label || measure.name] = measure.name;
      return entry;
    });
    options.br_value_measure.hidden = model.stepsMode !== "dimension";
    options.br_value_measure.default = model.measures[0] ? model.measures[0].name : "";
    options.br_total_match.hidden = config.br_total_mode !== "label";
    options.br_restart.hidden = model.stepsMode === "combined" || model.breakdown === "measures" || model.groups.length < 2;
    options.br_sort_dir.hidden = (config.br_sort || "data") === "data";
    const stacked = model.seriesLegend.length > 0;
    options.br_up_color.hidden = stacked;
    options.br_down_color.hidden = stacked;
    model.measures.forEach(function (measure, index) {
      const name = measure.label_short || measure.label || measure.name;
      options[roleKey(measure.name)] = {
        section: "Series", order: 100 + index * 2, type: "string", display: "select",
        label: name + ": role", default: "auto",
        values: [
          { Auto: "auto" },
          { Change: "delta" },
          { Total: "total" },
          { Subtotal: "subtotal" },
          { Hidden: "hidden" },
        ],
      };
      options[labelKey(measure.name)] = {
        section: "Series", order: 101 + index * 2, type: "string", label: name + ": label", placeholder: name,
      };
    });
    if (stacked && model.seriesLegend.length <= 24) {
      model.seriesLegend.forEach(function (item, index) {
        options[segColorKey(item.label)] = {
          section: "Colors", order: 20 + index, type: "string", display: "color",
          label: item.label, default: item.color,
        };
      });
    }
    return options;
  }

  function renderChart(root, element, laid, model, config, uid) {
    root.innerHTML = "";
    const groups = laid.groups;
    const flat = [];
    groups.forEach(function (group) {
      group.steps.forEach(function (step) { flat.push({ group: group, step: step }); });
    });
    if (!flat.length) {
      el("div", "br-empty", root).textContent = "Nothing to draw.";
      return;
    }

    const kind = fieldKind(model.formatField);
    const ys = [0];
    flat.forEach(function (item) { ys.push(item.step.yLow, item.step.yHigh); });
    let userMin = parseNum(config.br_y_min);
    let userMax = parseNum(config.br_y_max);
    if (userMin != null && userMax != null && userMin > userMax) {
      const swap = userMin;
      userMin = userMax;
      userMax = swap;
    }
    const scale = buildScale(Math.min.apply(null, ys), Math.max.apply(null, ys), userMin, userMax);
    const showTicks = config.br_y_labels !== false;
    const tickLabels = scale.ticks.map(function (tick) { return showTicks ? formatTick(tick, kind, scale.step) : ""; });
    const axisW = showTicks
      ? Math.ceil(Math.max.apply(null, tickLabels.map(function (label) { return textWidth(label, 11); })) + 16)
      : 8;

    const width = (element && element.clientWidth) || root.clientWidth || 800;
    const height = (element && element.clientHeight) || root.clientHeight || 420;
    const items = config.br_hide_legend ? [] : legendItems(groups, model, config);
    let legendH = 0;
    if (items.length && !config.br_hide_legend) {
      const legend = el("div", "br-legend", root);
      items.forEach(function (item) {
        const row = el("span", "br-legend-item", legend);
        el("span", "br-swatch", row, { background: item.color });
        row.appendChild(document.createTextNode(item.label));
      });
      legendH = legend.offsetHeight || 28;
    }

    const nGaps = Math.max(0, groups.length - 1);
    const gapW = nGaps ? 22 : 0;
    const plotPadL = 8;
    const plotPadR = 8;
    const plotBudget = Math.max(80, width - axisW);
    let colW = Math.floor((plotBudget - plotPadL - plotPadR - nGaps * gapW) / Math.max(1, flat.length));
    if (colW < 34) colW = 34;
    const barW = Math.max(6, Math.min(colW * 0.7, 64));
    const plotW = plotPadL + flat.length * colW + nGaps * gapW + plotPadR;
    const scrolls = axisW + plotW > width + 1;

    const labelMode = config.br_labels || "all";
    const labelsOn = labelMode !== "off";
    const labeledGroups = groups.filter(function (group) { return group.label; });
    const showGroups = config.br_group_labels !== false && labeledGroups.length > 0 &&
      labeledGroups.some(function (group) { return group.steps.length > 1; }) &&
      (labeledGroups.length > 1 || groups.some(function (group) { return group.singleWalk; }));
    function axisText(step) {
      if (showGroups && step.axisLabel) return step.axisLabel;
      return step.label || "";
    }
    const stepLabels = flat.map(function (item) { return axisText(item.step); });
    const fontSize = 11;
    const angle = chooseAngle(stepLabels, colW, fontSize, config.br_label_angle || "auto");
    const groupH = showGroups ? 34 : 0;
    const chartH = Math.max(180, height - legendH - (scrolls ? 16 : 0));
    const stepLabelH = Math.min(
      angleHeight(stepLabels, angle, fontSize),
      Math.max(24, Math.round((chartH - groupH) * 0.38))
    );
    const plotH = chartH - stepLabelH - groupH;
    const hasNeg = flat.some(function (item) { return item.step.yLow < -1e-9; });
    const plotTop = labelsOn ? 20 : 8;
    const plotBottom = plotH - (labelsOn && hasNeg ? 16 : 4);

    let cursor = plotPadL;
    groups.forEach(function (group, groupIndex) {
      if (groupIndex > 0) cursor += gapW;
      group.px0 = cursor;
      group.steps.forEach(function (step) {
        step.px = cursor;
        step.barX = cursor + (colW - barW) / 2;
        cursor += colW;
      });
      group.px1 = cursor;
    });

    function yOf(value) {
      const clamped = Math.max(scale.min, Math.min(scale.max, value));
      return plotBottom - ((clamped - scale.min) / (scale.max - scale.min)) * (plotBottom - plotTop);
    }

    const scroll = el("div", "br-scroll", root);
    const row = el("div", "br-chart", scroll, { width: (axisW + plotW) + "px", height: chartH + "px" });
    const axisWrap = el("div", "br-axis", row, { width: axisW + "px", height: plotH + "px" });
    const axis = svgEl("svg", { width: axisW, height: plotH }, axisWrap);
    if (showTicks) {
      scale.ticks.forEach(function (tick, index) {
        svgEl("text", {
          x: axisW - 8, y: yOf(tick) + 4, "font-size": 11, fill: MUTED, "font-family": FONT, "text-anchor": "end",
        }, axis).textContent = tickLabels[index];
      });
    }

    const svgH = plotH + stepLabelH + groupH;
    const plot = svgEl("svg", {
      width: plotW, height: svgH, style: "display:block;flex:0 0 auto;overflow:visible",
    }, row);

    if (config.br_y_grid !== false) {
      scale.ticks.forEach(function (tick) {
        const y = Math.round(yOf(tick)) + 0.5;
        svgEl("line", { x1: 0, x2: plotW, y1: y, y2: y, stroke: "#E6E8EB", "stroke-width": 1 }, plot);
      });
    }
    if (scale.min <= 0 && scale.max >= 0) {
      const y = Math.round(yOf(0)) + 0.5;
      svgEl("line", { x1: 0, x2: plotW, y1: y, y2: y, stroke: "#C5CAD1", "stroke-width": 1.25 }, plot);
    }

    const showConnectors = config.br_connectors !== false;
    if (showConnectors) {
      flat.forEach(function (item, index) {
        if (!index || item.step.breakBefore) return;
        const prev = flat[index - 1].step;
        const y = Math.round(yOf(item.step.levelBefore)) + 0.5;
        svgEl("line", {
          x1: prev.barX + barW, x2: item.step.barX, y1: y, y2: y,
          stroke: CONNECTOR, "stroke-width": 1.25,
        }, plot);
      });
    }

    flat.forEach(function (item, index) {
      svgEl("rect", {
        x: item.step.px, y: 0, width: colW, height: plotH, fill: "#4276BE", "fill-opacity": 0,
        "data-step": index, class: "br-hit",
      }, plot);
      item.step.segments.forEach(function (segment, segIndex) {
        if (!(Math.abs(segment.y1 - segment.y0) > 1e-9)) return;
        const y1 = yOf(segment.y1);
        const y0 = yOf(segment.y0);
        const rect = svgEl("rect", {
          x: item.step.barX,
          y: Math.min(y0, y1),
          width: barW,
          height: Math.max(1, Math.abs(y0 - y1)),
          fill: segmentColor(item.step, segment, config),
          "data-step": index,
          "data-seg": segIndex,
        }, plot);
        if (item.step.segments.length > 1) {
          rect.setAttribute("stroke", "#ffffff");
          rect.setAttribute("stroke-width", "1");
        }
        if (segment.links && segment.links.length) rect.setAttribute("style", "cursor:pointer");
        const title = svgEl("title", {}, rect);
        title.textContent = (segment.label || item.step.label) + ": " + (segment.formatted || item.step.valueText || "");
        if (labelsOn && labelMode !== "totals" && item.step.segments.length > 1) {
          const inside = segment.formatted || "";
          const later = item.step.segments.slice(segIndex + 1);
          let lo = Math.min(segment.y0, segment.y1);
          let hi = Math.max(segment.y0, segment.y1);
          later.forEach(function (other) {
            const olo = Math.min(other.y0, other.y1);
            const ohi = Math.max(other.y0, other.y1);
            if (ohi <= lo || olo >= hi) return;
            if (olo <= lo && ohi >= hi) { hi = lo; return; }
            if (olo <= lo) lo = Math.min(hi, ohi);
            else if (ohi >= hi) hi = Math.max(lo, olo);
            else if ((olo - lo) >= (hi - ohi)) hi = olo;
            else lo = ohi;
          });
          const top = yOf(hi);
          const bottom = yOf(lo);
          const band = Math.abs(bottom - top);
          if (band >= 16 && inside && textWidth(inside, fontSize) <= barW - 6) {
            const fill = segmentColor(item.step, segment, config);
            svgEl("text", {
              x: item.step.barX + barW / 2,
              y: (top + bottom) / 2 + 4,
              "font-size": fontSize,
              fill: isLight(fill) ? TEXT : "#ffffff",
              "font-family": FONT,
              "text-anchor": "middle",
              "pointer-events": "none",
            }, plot).textContent = inside;
          }
        }
      });
    });

    if (labelsOn) {
      flat.forEach(function (item) {
        const step = item.step;
        if (step.segments.length > 1 && labelMode !== "totals") return;
        if (labelMode === "totals" && step.role !== "total" && step.role !== "subtotal") return;
        const text = step.valueText || "";
        if (!text) return;
        if (textWidth(text, fontSize) > colW + 10) return;
        const positive = (step.net || 0) >= 0;
        const anchorValue = positive ? step.yHigh : step.yLow;
        const y = positive ? yOf(anchorValue) - 6 : yOf(anchorValue) + 12;
        svgEl("text", {
          x: step.barX + barW / 2, y: y, "font-size": fontSize, fill: TEXT, "font-family": FONT,
          "text-anchor": "middle", "pointer-events": "none",
        }, plot).textContent = text;
      });
    }

    flat.forEach(function (item) {
      const step = item.step;
      const text = svgEl("text", {
        x: step.barX + barW / 2,
        y: angle === 0 ? plotH + fontSize + 2 : plotH + 4,
        "font-size": fontSize,
        fill: TEXT,
        "font-family": FONT,
        "text-anchor": angle === 0 ? "middle" : "end",
      }, plot);
      if (angle) text.setAttribute("transform", "rotate(" + (-angle) + " " + (step.barX + barW / 2) + " " + (plotH + 4) + ")");
      text.textContent = axisText(step);
      svgEl("title", {}, text).textContent = step.label || axisText(step);
    });

    if (showGroups) {
      const clip = svgEl("defs", {}, plot);
      groups.forEach(function (group, groupIndex) {
        if (!group.label) return;
        const clipId = uid + "-g" + groupIndex;
        const clipPath = svgEl("clipPath", { id: clipId }, clip);
        svgEl("rect", { x: group.px0, y: plotH + stepLabelH, width: Math.max(0, group.px1 - group.px0), height: groupH }, clipPath);
        const mid = (group.px0 + group.px1) / 2;
        const lineY = plotH + stepLabelH + 5;
        const inset = Math.min(10, (group.px1 - group.px0) / 4);
        svgEl("path", {
          d: "M" + (group.px0 + inset) + " " + (lineY + 4) + " V" + lineY + " H" + (group.px1 - inset) + " V" + (lineY + 4),
          fill: "none", stroke: "#C5CAD1", "stroke-width": 1,
        }, plot);
        const label = svgEl("text", {
          x: mid, y: lineY + 15, "font-size": 12, "font-weight": 600, fill: MUTED, "font-family": FONT,
          "text-anchor": "middle", "clip-path": "url(#" + clipId + ")",
        }, plot);
        label.textContent = group.label;
        svgEl("title", {}, label).textContent = group.label;
      });
    }

    const tip = el("div", "br-tip", root);
    function showTip(index, event) {
      const item = flat[index];
      if (!item) return;
      tip.innerHTML = "";
      const title = el("div", null, tip, { fontWeight: "600", marginBottom: "2px" });
      const stepName = item.step.label || "";
      title.textContent = item.group.label && stepName.indexOf(item.group.label) !== 0
        ? item.group.label + " · " + stepName
        : stepName;
      if (item.step.segments.length > 1) {
        item.step.segments.forEach(function (segment) {
          if (!segment.value) return;
          const line = el("div", null, tip, { display: "flex", alignItems: "center", gap: "6px" });
          el("span", "br-swatch", line, { background: segmentColor(item.step, segment, config) });
          line.appendChild(document.createTextNode((segment.label || "") + ": "));
          const strong = el("b", null, line);
          strong.textContent = segment.formatted || "";
        });
      }
      const net = el("div", null, tip);
      net.textContent = (item.step.segments.length > 1 ? "Net: " : "Value: ") + (item.step.valueText || "");
      const running = el("div", null, tip, { color: "#D5D8DC" });
      running.textContent = "Running total: " + (item.step.runningText || "");
      tip.style.display = "block";
      const bounds = root.getBoundingClientRect();
      let x = event.clientX - bounds.left + 14;
      let y = event.clientY - bounds.top + 14;
      if (x + tip.offsetWidth > bounds.width) x = event.clientX - bounds.left - tip.offsetWidth - 14;
      if (y + tip.offsetHeight > bounds.height) y = event.clientY - bounds.top - tip.offsetHeight - 14;
      tip.style.left = Math.max(0, x) + "px";
      tip.style.top = Math.max(0, y) + "px";
    }

    plot.addEventListener("mousemove", function (event) {
      const target = event.target.closest ? event.target.closest("[data-step]") : null;
      if (!target) { tip.style.display = "none"; return; }
      showTip(+target.getAttribute("data-step"), event);
    });
    plot.addEventListener("mouseleave", function () { tip.style.display = "none"; });
    plot.addEventListener("click", function (event) {
      const target = event.target.closest ? event.target.closest("[data-seg]") : null;
      if (!target || !window.LookerCharts || !LookerCharts.Utils) return;
      const step = flat[+target.getAttribute("data-step")];
      const segment = step && step.step.segments[+target.getAttribute("data-seg")];
      if (segment && segment.links && segment.links.length) {
        LookerCharts.Utils.openDrillMenu({ links: segment.links, event: event });
      }
    });
  }

  looker.plugins.visualizations.add({
    id: "bridge",
    label: "Bridge",
    options: baseOptions(),

    create: function (element) {
      element.innerHTML = "";
      const style = document.createElement("style");
      style.textContent = CSS;
      element.appendChild(style);
      this._root = el("div", "br-root", element);
      this._optionSig = null;
      this._uid = "br" + Math.floor(Math.random() * 1e9).toString(36);
    },

    updateAsync: function (data, element, config, queryResponse, details, done) {
      if (!this._root || !element.contains(this._root)) this.create(element);
      this.clearErrors();
      config = config || {};
      try {
        const fields = readFields(queryResponse, config);
        ensureConfig(config, fields.measures);
        const model = buildModel(data, queryResponse, config);
        if (model.error) {
          this.addError({ title: model.error.title, message: model.error.message });
          this._root.innerHTML = "";
          el("div", "br-empty", this._root).textContent = model.error.message;
          done();
          return;
        }
        this._syncOptions(model, config);
        const laid = layoutModel(model, {
          restart: model.groups.some(function (group) { return group.singleWalk; }) ? false : !!config.br_restart,
          showTotal: config.br_show_total,
          totalLabel: config.br_total_label,
          formatValue: formatByField,
        });
        renderChart(this._root, element, laid, model, config, this._uid);
      } catch (err) {
        this.addError({ title: "Couldn't draw the bridge", message: String(err && err.message ? err.message : err) });
      }
      done();
    },

    _syncOptions: function (model, config) {
      const sig = [
        model.stepsMode,
        model.breakdown,
        config.br_total_mode,
        config.br_sort,
        model.measures.map(function (measure) { return measure.name; }).join("|"),
        model.dims.map(function (dim) { return dim.name; }).join("|"),
        model.groups.length,
        model.seriesLegend.map(function (item) { return item.label; }).join("|"),
      ].join("~");
      if (sig === this._optionSig) return;
      this._optionSig = sig;
      this.trigger("registerOptions", optionSchema(config, model));
    },

    _buildModel: buildModel,
    _layoutModel: layoutModel,
    _applyValueFormat: applyValueFormat,
    _readFields: readFields,
  });
})();
