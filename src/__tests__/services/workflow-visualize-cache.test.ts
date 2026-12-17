import { describe, expect, it } from "vitest";
import type { ObjectInfo, WorkflowJSON } from "../../comfyui/types.js";
import { convertToMermaid } from "../../services/mermaid-converter.js";
import { detectSections } from "../../services/workflow-sections.js";
import { extractCategoryMapFromSkillMarkdown } from "../../services/skill-cache.js";

describe("skill-cache category integration for workflow visualization", () => {
  const sampleSkillMarkdown = [
    "# Custom Pack",
    "",
    "## Nodes",
    "",
    "### UCS Block Sampler",
    "**Class**: `UCS_BlockSampler`",
    "**Category**: Ultracreative Studio/sampling",
    "",
    "### UCS Pipeline Image Saver",
    "**Class**: `UCS_PipelineImageSaver`",
    "**Category**: Ultracreative Studio/output",
    "",
    "### Unknown Helper",
    "**Class**: `UnknownHelper`",
    "**Category**: unknown",
  ].join("\n");

  it("extracts class_type -> category mappings from SKILL.md and skips unknown", () => {
    const map = extractCategoryMapFromSkillMarkdown(sampleSkillMarkdown);
    expect(map).toEqual({
      UCS_BlockSampler: "Ultracreative Studio/sampling",
      UCS_PipelineImageSaver: "Ultracreative Studio/output",
    });
  });

  it("uses cached categoryMap in convertToMermaid to group custom nodes instead of Utility", () => {
    const categoryMap = extractCategoryMapFromSkillMarkdown(sampleSkillMarkdown);
    const workflow: WorkflowJSON = {
      "1": { class_type: "UCS_BlockSampler", inputs: {} },
      "2": { class_type: "UCS_PipelineImageSaver", inputs: { gen_pipe: ["1", 0] } },
    };

    const withoutCache = convertToMermaid(workflow);
    expect(withoutCache).toContain("subgraph Utility");
    expect(withoutCache).not.toContain("subgraph Sampling");

    const withCache = convertToMermaid(workflow, { categoryMap });
    expect(withCache).toContain("subgraph Sampling");
    expect(withCache).toContain("subgraph Output");
    expect(withCache).not.toContain("subgraph Utility");
  });

  it("falls back to cached categoryMap in detectSections while letting live objectInfo win", () => {
    const categoryMap = extractCategoryMapFromSkillMarkdown(sampleSkillMarkdown);
    const workflow: WorkflowJSON = {
      "1": { class_type: "UCS_BlockSampler", inputs: {} },
      "2": { class_type: "UCS_PipelineImageSaver", inputs: { gen_pipe: ["1", 0] } },
    };

    const offlineDetection = detectSections(workflow, {}, categoryMap);
    expect(offlineDetection.nodeToSection.get("1")).toBe("sampling");
    expect(offlineDetection.nodeToSection.get("2")).toBe("output");

    const liveObjectInfo: ObjectInfo = {
      UCS_BlockSampler: {
        input: {},
        output: ["UME_PIPELINE"],
        output_is_list: [false],
        output_name: ["gen_pipe"],
        name: "UCS_BlockSampler",
        display_name: "Block Sampler",
        description: "",
        python_module: "custom_nodes.comfyui-toolkit",
        category: "image/custom",
        output_node: false,
      },
    };
    const hybridDetection = detectSections(workflow, liveObjectInfo, categoryMap);
    expect(hybridDetection.nodeToSection.get("1")).toBe("image");
    expect(hybridDetection.nodeToSection.get("2")).toBe("output");
  });
});
