import fs from "fs";
import path from "path";

import {
  allDevEventNames,
  DataLogLevel,
  DevDataLogEvent,
  devDataVersionedSchemas,
} from "@continuedev/config-yaml";
import { fetchwithRequestOptions } from "@continuedev/fetch";
import * as URI from "uri-js";
import { fileURLToPath } from "url";
import { AnyZodObject } from "zod";
import { Core } from "../core.js";
import { ContinueConfig, IdeInfo, IdeSettings } from "../index.js";
import { getDevDataFilePath } from "../util/paths.js";
import { joinPathsToUri } from "../util/uri.js";
import {
  makeSaltProvider,
  readPathMode,
  sanitizeForLocalLog,
} from "./devDataSanitize.js";
import { BoundedAppendLog, readDevDataSettings } from "./devDataWriter.js";

const DEFAULT_DEV_DATA_LEVEL: DataLogLevel = "all";
export const LOCAL_DEV_DATA_VERSION = "0.2.0";
export class DataLogger {
  private static instance: DataLogger | null = null;
  core?: Core;
  ideSettingsPromise?: Promise<IdeSettings>;
  ideInfoPromise?: Promise<IdeInfo>;

  private constructor() {}

  public static getInstance(): DataLogger {
    if (DataLogger.instance === null) {
      DataLogger.instance = new DataLogger();
    }
    return DataLogger.instance;
  }

  async addBaseValues(
    body: Record<string, any>,
    eventName: string,
    schema: string,
    zodSchema: AnyZodObject,
  ): Promise<Record<string, any>> {
    const newBody = { ...body };
    const ideSettings = await this.ideSettingsPromise;
    const ideInfo = await this.ideInfoPromise;

    if ("eventName" in zodSchema.shape) {
      newBody.eventName = eventName;
    }
    if (!newBody.timestamp && "timestamp" in zodSchema.shape) {
      newBody.timestamp = new Date().toISOString();
    }
    if ("schema" in zodSchema.shape) {
      newBody.schema = schema;
    }
    if ("userAgent" in zodSchema.shape) {
      newBody.userAgent = ideInfo
        ? `${ideInfo.name}/${ideInfo.version} (Continue/${ideInfo.extensionVersion})`
        : "Unknown/Unknown (Continue/Unknown)";
    }
    if ("selectedProfileId" in zodSchema.shape) {
      newBody.selectedProfileId =
        this.core?.configHandler.currentProfile?.profileDescription.id ?? "";
    }
    if ("userId" in zodSchema.shape) {
      newBody.userId = ideSettings?.userToken ?? "";
    }

    return newBody;
  }

  /**
   * Local files in ~/.continue/dev_data. By default only the "noCode" form of each event is kept
   * (no prompts, completions or code). Full content is written only when the user sets
   * CONTINUE_DEV_DATA_LOG=full; see devDataWriter.ts for the size limits and rotation.
   */
  readonly localLog = new BoundedAppendLog({
    settings: () => readDevDataSettings(),
  });

  /**
   * Files that the user configured as `data:` destinations. Written like the local log (queued,
   * appended in the background, never blocking or failing the request) but never rotated away
   * silently below a generous size, because the user chose to collect this data.
   */
  readonly destinationLog = new BoundedAppendLog({
    settings: () => ({
      mode: "metrics",
      maxFileBytes: 256 * 1024 * 1024,
      maxFiles: 5,
      paths: "full",
    }),
  });

  private readonly pathSalt = makeSaltProvider(() =>
    path.dirname(
      path.dirname(getDevDataFilePath("autocomplete", LOCAL_DEV_DATA_VERSION)),
    ),
  );

  async logLocalData(event: DevDataLogEvent) {
    try {
      const { mode } = readDevDataSettings();
      if (mode === "off") return;
      const level = mode === "full" ? "all" : "noCode";
      const localSchema =
        devDataVersionedSchemas[LOCAL_DEV_DATA_VERSION][level][event.name];

      if (!localSchema) {
        // an event type without a content-free form is not written in the default mode
        if (mode === "full") {
          throw new Error(
            `Schema ${LOCAL_DEV_DATA_VERSION} doesn't exist at level "all"`,
          );
        }
        return;
      }
      const filepath: string = getDevDataFilePath(
        event.name,
        LOCAL_DEV_DATA_VERSION,
      );

      const eventDataWithBaseValues = await this.addBaseValues(
        event.data,
        event.name,
        LOCAL_DEV_DATA_VERSION,
        localSchema,
      );

      const parsed = localSchema?.safeParse(eventDataWithBaseValues);
      if (parsed?.success) {
        // Paths and the user token are removed unless the user opted in to full logging or to
        // full paths (see devDataSanitize.ts)
        const { paths } = readDevDataSettings();
        const record =
          mode === "full" || paths === "full"
            ? parsed.data
            : sanitizeForLocalLog(parsed.data, { paths, salt: this.pathSalt });
        // queued and written in the background, size-limited and rotated: never blocks the
        // request and a failing disk never fails it
        this.localLog.write(filepath, JSON.stringify(record));
      }
    } catch (error) {
      console.error("Error logging local dev data:", error);
    }
  }

  async logDevData(event: DevDataLogEvent) {
    // Local log: content-free by default, see logLocalData
    await this.logLocalData(event);

    // Remote logs
    const config = (await this.core?.configHandler.loadConfig())?.config;
    if (config?.data?.length) {
      await Promise.allSettled(
        config.data.map((dataConfig) =>
          this.logToOneDestination(dataConfig, event),
        ),
      );
    }
  }

  async parseEventData(
    event: DevDataLogEvent,
    schema: string,
    level: "all" | "noCode",
  ) {
    const versionSchemas = devDataVersionedSchemas[schema];
    if (!versionSchemas) {
      throw new Error(
        `Attempting to log dev data to non-existent version ${schema}`,
      );
    }

    const levelSchemas = versionSchemas[level];
    if (!levelSchemas) {
      throw new Error(
        `Attempting to log dev data at level ${level} for version ${schema} which does not exist`,
      );
    }

    const zodSchema = levelSchemas[event.name];
    if (!zodSchema) {
      throw new Error(
        `Attempting to log dev data for event ${event.name} at level ${level} for version ${schema}: no schema found`,
      );
    }

    const eventDataWithBaseValues = await this.addBaseValues(
      event.data,
      event.name,
      schema,
      zodSchema,
    );

    const parsed = zodSchema.safeParse(eventDataWithBaseValues);
    if (!parsed.success) {
      throw new Error(
        `Failed to parse event data for event ${event.name} and schema ${schema}\n:${parsed.error.toString()}`,
      );
    }

    return parsed.data;
  }

  async logToOneDestination(
    dataConfig: NonNullable<ContinueConfig["data"]>[number],
    event: DevDataLogEvent,
  ) {
    try {
      if (!dataConfig) {
        return;
      }

      // First extract the data schema based on the version and level
      const { schema } = dataConfig;
      const level = dataConfig.level ?? DEFAULT_DEV_DATA_LEVEL;

      // Skip event if `events` is specified and does not include the event
      const events = dataConfig.events ?? allDevEventNames;
      if (!events.includes(event.name)) {
        return;
      }

      // Parse the event data, throwing if it fails
      const parsed = await this.parseEventData(event, schema, level);

      const uriComponents = URI.parse(dataConfig.destination);

      // Send to remote server
      if (uriComponents.scheme === "https" || uriComponents.scheme === "http") {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };

        if (dataConfig.apiKey) {
          headers["Authorization"] = `Bearer ${dataConfig.apiKey}`;
        }

        const profileId =
          this.core?.configHandler.currentProfile?.profileDescription.id ?? "";
        const response = await fetchwithRequestOptions(
          dataConfig.destination,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              name: event.name,
              data: parsed,
              schema,
              level,
              profileId,
            }),
          },
          dataConfig.requestOptions,
        );
        if (!response.ok) {
          throw new Error(
            `Post request failed. ${response.status}: ${response.statusText}`,
          );
        }
      } else if (uriComponents.scheme === "file") {
        // Write to jsonl file for local file URIs. This is the data at the configured level, like
        // the http destinations get (it used to be the unfiltered event, so a "noCode" file
        // destination still received prompts and code), and it is written in the background.
        const dirUri = joinPathsToUri(dataConfig.destination, schema);
        const dirPath = fileURLToPath(dirUri);

        await fs.promises.mkdir(dirPath, { recursive: true });
        const filepath = path.join(dirPath, `${event.name}.jsonl`);
        this.destinationLog.write(filepath, JSON.stringify(parsed));
      } else {
        throw new Error(`Unsupported URI scheme ${uriComponents.scheme}`);
      }
    } catch (error) {
      console.error(
        `Error logging data to ${dataConfig.destination}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
}
