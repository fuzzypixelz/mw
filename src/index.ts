#!/usr/bin/env node

import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import {
  flat,
  parse,
  toDateRange,
  toDateRangeIso,
  type DateRange,
  type ParseResult,
  type Recurrence,
} from "@markwhen/parser";
import RRulePackage from "@markwhen/rrule";
import { readFileSync, writeFileSync, watch } from "fs";
import { fileURLToPath } from "url";
import path from "path";
import express from "express";
import { parse as parseHtml } from "node-html-parser";
import { WebSocketServer } from "ws";
import ICAL from "ical.js";
import { DateTime } from "luxon";
import { dateRangeToString } from "./dateTimeUtilities.js";

const er = (m: string) => {
  process.stderr.write(m);
  process.exit(1);
};

type ViewType = "timeline" | "calendar" | "resume" | "json";

const argv = yargs(hideBin(process.argv))
  .usage(
    "$0 <inputFile> [-o <outputType>] [-d <destination>] [--auto-center]"
  )
  .option("outputType", {
    alias: "o",
    choices: ["json", "timeline", "calendar", "resume"],
    desc: 'Output type. Defaults to simply parsing the document and returning json. Specify a view like "timeline" to produce an html document.',
  })
  .option("destination", {
    alias: "d",
    string: true,
    description:
      'Output destination, e.g., "timeline.html". If "output" is not specified, will infer the output from the filename. For example, "MyTimeline.json" will produce json, "product_calendar.html" will produce the calendar view, "personal_timeline.html" will produce the timeline view, etc.',
  })
  .option("auto-center", {
    boolean: true,
    default: false,
    description: "Center timeline output on its full event range when loaded",
  })
  .option("port", {
    alias: "p",
    number: true,
    description: "If serving, port to serve from",
    default: 3000,
  })
  .option("socketPort", {
    alias: "s",
    number: true,
    desc: "If serving, port to serve socket from",
    default: 3001,
  })
  .demandCommand(1, "Provide an input markwhen file").argv;

function getParseFromFile(inputFileName: string | number) {
  const content = readFileSync(inputFileName, "utf-8");
  const parsed = parse(content);
  return { parsed, rawText: content };
}

function injectScript(domString: string, jsToInject: string) {
  const html = parseHtml(domString);
  const script = `<script>${jsToInject}</script>`;
  const head = html.getElementsByTagName("head")[0];
  head.innerHTML = script + head.innerHTML;
  return html.toString();
}

function templateHtml(viewType: Exclude<ViewType, "json">) {
  const currentPath = path.dirname(fileURLToPath(import.meta.url));
  const templateHtml = readFileSync(
    path.resolve(currentPath, `../view-templates/${viewType}.html`),
    "utf-8"
  );
  return templateHtml;
}

const appState = (
  parsed: ParseResult,
  rawText: string,
  viewType: Exclude<ViewType, "json">
) => ({
  rawText,
  parsed: viewType === "timeline" ? parsed : [parsed],
  transformed: parsed.events,
});

const recurrenceLimit = 100;

function expandRange(dateRange: DateRange, recurrence: Recurrence) {
  const duration = dateRange.toDateTime.diff(dateRange.fromDateTime);
  const rule = new RRulePackage.RRule({
    ...recurrence,
    until: recurrence.until
      ? DateTime.fromISO(recurrence.until).toJSDate()
      : undefined,
    dtstart: dateRange.fromDateTime.toJSDate(),
  });
  const starts: DateTime[] = [];
  rule.all((date, index) => {
    if (index >= recurrenceLimit) {
      return false;
    }
    starts.push(DateTime.fromJSDate(date));
    return true;
  });

  return starts.length
    ? starts.map((fromDateTime) => ({
        fromDateTime,
        toDateTime: fromDateTime.plus(duration),
      }))
    : [dateRange];
}

function fullEventRange(parsed: ParseResult): DateRange {
  let fullRange: DateRange | undefined;

  for (const event of flat(parsed.events)) {
    const eventRange = toDateRange(event.dateRangeIso);
    const eventRanges = event.recurrence
      ? expandRange(eventRange, event.recurrence)
      : [eventRange];

    for (const range of eventRanges) {
      fullRange = fullRange
        ? {
            fromDateTime:
              +range.fromDateTime < +fullRange.fromDateTime
                ? range.fromDateTime
                : fullRange.fromDateTime,
            toDateTime:
              +range.toDateTime > +fullRange.toDateTime
                ? range.toDateTime
                : fullRange.toDateTime,
          }
        : range;
    }
  }

  return (
    fullRange || {
      fromDateTime: DateTime.now().minus({ years: 5 }),
      toDateTime: DateTime.now().plus({ years: 5 }),
    }
  );
}

function autoCenterScript(parsed: ParseResult) {
  const message = {
    type: "jumpToRange",
    request: true,
    id: "markwhen_auto_center",
    params: { dateRangeIso: toDateRangeIso(fullEventRange(parsed)) },
  };

  return `window.addEventListener("load", function () {
  window.postMessage(${JSON.stringify(message)}, "*");
}, { once: true });`;
}

function initialStateScript(
  parsed: ParseResult,
  rawText: string,
  viewType: Exclude<ViewType, "json">,
  autoCenter: boolean,
  wsPort?: number
) {
  const scripts = [];
  if (wsPort) {
    scripts.push(`var __markwhen_wss_url = "ws://localhost:${wsPort}"`);
  }
  scripts.push(
    `var __markwhen_initial_state = ${JSON.stringify(
      appState(parsed, rawText, viewType)
    )}`
  );
  if (autoCenter) {
    scripts.push(autoCenterScript(parsed));
  }
  return scripts.join(";\n");
}

function getInitialHtml(
  parsed: ParseResult,
  rawText: string,
  viewType: ViewType,
  autoCenter: boolean = false
) {
  if (viewType === "json") {
    return JSON.stringify(parsed);
  }

  return injectScript(
    templateHtml(viewType),
    initialStateScript(
      parsed,
      rawText,
      viewType,
      autoCenter && viewType === "timeline"
    )
  );
}

async function main() {
  const args = await argv;
  let inputFileName = "" + args._[0];
  let serving = false;
  if (inputFileName === "serve") {
    serving = true;
    inputFileName = "" + args._[1];
    if (!inputFileName) {
      er("Provide an input markwhen file");
    }
  }

  if (
    [".ical", ".ics", ".ifb", ".icalendar"].some((ext) =>
      inputFileName.endsWith(ext)
    )
  ) {
    // is ical
    const content = readFileSync(inputFileName, "utf-8");
    let markwhenText = "";
    const icalParse = ICAL.parse(content);
    const component = new ICAL.Component(icalParse);
    const vevents = component.getAllSubcomponents("vevent");
    for (const vevent of vevents) {
      const event = new ICAL.Event(vevent);

      const timezone =
        component
          .getFirstSubcomponent("vtimezone")
          ?.getFirstPropertyValue<string>("tzid") || "";

      const fromDateTime = timezone
        ? DateTime.fromISO(event.startDate.toString(), { zone: timezone })
        : DateTime.fromMillis(event.startDate.toUnixTime() * 1000);

      const toDateTime = timezone
        ? DateTime.fromISO(event.startDate.toString(), { zone: timezone })
        : DateTime.fromMillis(event.endDate.toUnixTime() * 1000);

      markwhenText += `${dateRangeToString(
        {
          fromDateTime,
          toDateTime,
        },
        "day",
        undefined
      )}: ${event.summary}\n`;
      if (event.description) {
        const adjustedDescription = event.description
          .split("\n")
          .filter((line) => !line.startsWith("-::~:~"))
          .join("\n");
        markwhenText += `${adjustedDescription}\n`;
      }
    }
    const fileName =
      inputFileName.substring(0, inputFileName.lastIndexOf(".")) + ".mw";
    writeFileSync(fileName, markwhenText);
    return;
  }
  const { parsed, rawText } = getParseFromFile(inputFileName);

  const desintationArgsIndex = serving ? 2 : 1;
  if (args.destination && args._[desintationArgsIndex]) {
    er(
      `Ambiguous output - ${args.destination} & ${args._[desintationArgsIndex]}`
    );
    return;
  }

  let destination: string | undefined;
  if (args.destination) {
    destination = args.destination;
  } else if (args._[desintationArgsIndex]) {
    destination = `${args._[desintationArgsIndex]}`;
  }

  let outputType = args.outputType as ViewType | undefined;
  if (!args.outputType) {
    // Try to infer output type from filename
    const options = [
      [".json", "json"],
      ["timeline.html", "timeline"],
      ["calendar.html", "calendar"],
      ["resume.html", "resume"],
    ] as [string, typeof outputType][];

    for (const option of options) {
      if (destination?.endsWith(option[0])) {
        outputType = option[1];
      }
    }
  }

  if (!outputType) {
    const headerPreferredView = parsed.header?.preferredView;
    if (
      headerPreferredView &&
      ["timeline", "resume", "calendar"].includes(headerPreferredView)
    ) {
      outputType = headerPreferredView as Exclude<ViewType, "json">;
    } else {
      outputType = "timeline";
    }
  }

  if (args.autoCenter && outputType !== "timeline") {
    er("--auto-center can only be used with timeline output");
    return;
  }

  if (serving) {
    if (outputType === "json") {
      console.log(
        "Specify a view to serve with --output: `mw serve file.mw --output timeline`"
      );
      return;
    }
    const wsPort =
      parseInt(process.env.SOCKET_PORT || "0") || args.socketPort || 3001;
    const wss = new WebSocketServer({ port: wsPort });
    wss.on("connection", (ws) => {
      watch(path.join("" + inputFileName), "utf-8", (type, f) => {
        console.log("Updating...");
        const { parsed, rawText } = getParseFromFile(inputFileName);
        ws.send(
          JSON.stringify({
            type: "state",
            request: true,
            id: `markwhen_1234`,
            params: appState(
              parsed,
              rawText,
              outputType as Exclude<ViewType, "json">
            ),
          })
        );
      });
    });

    const app = express();
    app.get("/", (req, res) => {
      const html = injectScript(
        templateHtml(outputType as Exclude<ViewType, "json">),
        initialStateScript(
          parsed,
          rawText,
          outputType as Exclude<ViewType, "json">,
          args.autoCenter,
          wsPort
        )
      );
      res.status(200).send(html);
    });

    const port = process.env.PORT || args.port || 3000;
    app.listen(port);
    console.log(`Server running at http://localhost:${port}`);
  } else if (outputType === "json") {
    const asJson = JSON.stringify(parsed);
    writeFileSync(destination || "timeline.mw.json", asJson);
    return;
  } else {
    const initialHtml = getInitialHtml(
      parsed,
      rawText,
      outputType,
      args.autoCenter
    );
    writeFileSync(destination || `${outputType}.html`, initialHtml);
  }
}

main();
