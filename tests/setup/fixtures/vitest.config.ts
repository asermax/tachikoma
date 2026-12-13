import { defineConfig } from "vitest/config";

import rootConfig from "../../../vitest.config.ts";

export default defineConfig({
  ...rootConfig,
  test: {
    ...rootConfig.test,
    include: ["tests/setup/fixtures/*.fixture.ts"],
  },
});
