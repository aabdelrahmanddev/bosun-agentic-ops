import {
  type CompileIssue,
  DEMO_TOOL_CATALOGUE,
  EXECUTOR_FUNCTION_TIMEOUT_SECONDS,
  RISK_CLASSES,
  WorkflowSpecSchema,
} from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import {
  createRuleRegistry,
  FREIGHT_RULES,
  hasErrors,
  MAX_STEP_TIMEOUT_SECONDS,
  type PriceTable,
  TASK_REPORT_MARGIN_SECONDS,
  validateWorkflow,
} from '../src/index.ts';
import {
  agentOf,
  clone,
  codes,
  contextPack,
  issuesOf,
  type LooseSpec,
  manifestDiscrepancySpec,
  models,
  sops,
  specCopy,
  stepOf,
} from './support/fixtures.ts';

const find = (issues: readonly CompileIssue[], code: string): CompileIssue => {
  const found = issues.find((issue) => issue.code === code);
  if (found === undefined)
    throw new Error(`no issue ${code}; have ${issues.map((issue) => issue.code).join(', ')}`);
  return found;
};

describe('validateWorkflow', () => {
  it('finds nothing wrong with the manifest-discrepancy workflow', () => {
    const spec = WorkflowSpecSchema.parse(manifestDiscrepancySpec);
    const issues = validateWorkflow(spec, { tools: DEMO_TOOL_CATALOGUE, sops, contextPack });
    expect(issues).toEqual([]);
    expect(hasErrors(issues)).toBe(false);
  });

  describe('the agent boundary (§6.4)', () => {
    it.each(
      DEMO_TOOL_CATALOGUE.filter((tool) => tool.risk !== 'read' && tool.risk !== 'low').map((tool) => [
        tool.mcpName,
        tool.risk,
      ]),
    )('refuses an agent that holds %s (%s)', (name, risk) => {
      const issues = issuesOf((spec) => {
        agentOf(spec, 'discrepancy-investigator').tools = ['tms___getShipment', name];
      });
      const issue = find(issues, `agent_holds_${risk}_tool`);
      expect(issue.severity).toBe('error');
      expect(issue.path).toEqual(['agents', 1, 'tools', 1]);
      expect(issue.message).toContain(name);
    });

    it('covers every risk class above "low", so a new class cannot slip through', () => {
      const refused = RISK_CLASSES.filter((risk) => risk !== 'read' && risk !== 'low');
      expect(refused).toEqual(['write', 'monetary', 'destructive', 'external']);
      for (const risk of refused) {
        expect(DEMO_TOOL_CATALOGUE.some((tool) => tool.risk === risk)).toBe(true);
      }
    });

    it('accepts reads and low-risk writes that are idempotent by key', () => {
      const issues = issuesOf((spec) => {
        agentOf(spec, 'discrepancy-investigator').tools = [
          'tms___getShipment',
          'tms___listContainerEvents',
          'tms___findChange',
          'tms___createException',
        ];
      });
      expect(codes(issues)).toEqual([]);
    });

    it('refuses a low-risk write without an idempotency key, by the catalogue and not by the spec', () => {
      const tools = DEMO_TOOL_CATALOGUE.map((tool) =>
        tool.mcpName === 'slack___postMessage' ? { ...tool, risk: 'low' as const } : tool,
      );
      const issues = issuesOf(
        (spec) => {
          agentOf(spec, 'discrepancy-investigator').tools = ['slack___postMessage'];
          stepOf(spec, 'notify-team').risk = 'low';
        },
        { tools },
      );
      expect(codes(issues)).toContain('agent_tool_not_idempotent');
    });

    it('refuses an amount that comes from an agent', () => {
      const issues = issuesOf((spec) => {
        stepOf(spec, 'post-fees').input = {
          reference: '{{steps.extract.shipmentRef}}',
          containerNo: '{{item.containerNo}}',
          chargeType: 'REWEIGH_FEE',
          amountMinor: '{{steps.investigate.cause}}',
          currency: 'EUR',
        };
      });
      expect(find(issues, 'amount_from_agent').path).toEqual(['steps', 5, 'input', 'amountMinor']);
    });
  });

  describe('the Rule of Two (§6.4, §9.3 layer 2)', () => {
    // The investigator (step 3) holds tms___createException, a low-risk write the agent lane may call.
    const withInput = (input: Record<string, unknown>, change?: (spec: LooseSpec) => void) =>
      issuesOf((spec) => {
        stepOf(spec, 'investigate').input = input;
        change?.(spec);
      });
    const violation = (issues: readonly CompileIssue[]) => find(issues, 'rule_of_two_violation');

    it('refuses an agent that holds a state-changing tool and reads the trigger', () => {
      const issue = violation(withInput({ reference: '{{trigger.shipmentRef}}' }));
      expect(issue.severity).toBe('error');
      expect(issue.path).toEqual(['steps', 3, 'input', 'reference']);
      expect(issue.message).toContain('tms___createException');
      expect(issue.message).toContain('"trigger.shipmentRef"');
      expect(issue.message).toContain('Rule of Two');
    });

    it('refuses one that reads what a model extracted, whole, in part or inside a text', () => {
      for (const value of [
        '{{steps.extract}}',
        '{{steps.extract.containers[0].containerNo}}',
        'Shipment {{steps.extract.shipmentRef}}, as the manifest says',
        { nested: ['{{default(steps.extract.shipmentRef, "none")}}'] },
      ]) {
        const issue = violation(
          withInput({ discrepancies: '{{steps.validate.discrepantContainers}}', value }),
        );
        expect(issue.path.slice(0, 4), JSON.stringify(value)).toEqual(['steps', 3, 'input', 'value']);
        expect(issue.message).toContain('the output of the agent step "extract"');
      }
    });

    it('follows untrusted text through a rule output that copies it from its input', () => {
      for (const output of ['invalidContainerNumbers', 'unmatchedContainers']) {
        const issue = violation(withInput({ lines: `{{steps.validate.${output}}}` }));
        expect(issue.message).toContain(`"steps.validate.${output}", which copies text from`);
      }
      // The whole output of the step includes those lists.
      expect(codes(withInput({ all: '{{steps.validate}}' }))).toContain('rule_of_two_violation');
    });

    it('follows it into the element of a foreach', () => {
      const issue = violation(
        withInput({ container: '{{item.containerNo}}' }, (spec) => {
          stepOf(spec, 'investigate').foreach = '{{steps.extract.containers}}';
        }),
      );
      expect(issue.path).toEqual(['steps', 3, 'input', 'container']);
      expect(issue.message).toContain('"item", an element of');
    });

    it('accepts typed fields: matched lines, validated numbers, counts and amounts, and reads', () => {
      const issues = withInput({
        reference: '{{steps.booking.reference}}',
        discrepancies: '{{steps.validate.discrepantContainers}}',
        validNumbers: '{{steps.validate.validContainerNumbers}}',
        // A count or an amount carries no text, whatever it was computed from.
        unmatchedLineCount: '{{length(steps.validate.unmatchedContainers)}}',
        extractedLineCount: '{{length(steps.extract.containers)}}',
        totalFee: '{{formatMinor(steps.validate.totalFeeMinor, steps.validate.reweighFeeCurrency)}}',
        // The system of record's answer is trusted, even to a read keyed by an extracted reference.
        booking: '{{steps.booking}}',
      });
      expect(codes(issues)).toEqual([]);
    });

    it('lets an agent read untrusted content when it holds only reads, or no tool at all', () => {
      const readsOnly = withInput(
        { manifest: '{{steps.extract}}', raw: '{{trigger.manifestText}}' },
        (spec) => {
          agentOf(spec, 'discrepancy-investigator').tools = [
            'tms___getShipment',
            'tms___listContainerEvents',
          ];
        },
      );
      expect(codes(readsOnly)).toEqual([]);
      // The extractor of the fixture reads the trigger and holds no tool.
      expect(stepOf(specCopy(), 'extract').input).toEqual({ documentRef: '{{trigger.documentRef}}' });
    });

    it('treats a rule that does not say what it copies as copying every input', () => {
      const tolerance = FREIGHT_RULES.get('ont:WeightToleranceRule');
      if (tolerance === undefined) throw new Error('no tolerance rule');
      const { textSources: _unsaid, ...silent } = tolerance;
      const rules = createRuleRegistry([
        silent,
        ...[...FREIGHT_RULES.values()].filter((rule) => rule.iri !== tolerance.iri),
      ]);
      const issues = issuesOf(
        (spec) => {
          stepOf(spec, 'investigate').input = { discrepancies: '{{steps.validate.discrepantContainers}}' };
        },
        { rules },
      );
      expect(violation(issues).message).toContain('"steps.validate.discrepantContainers"');
    });
  });

  describe('references', () => {
    it('reports duplicate step ids and duplicate agents', () => {
      const issues = issuesOf((spec) => {
        stepOf(spec, 'booking').id = 'extract';
        spec.agents.push(clone(agentOf(spec, 'manifest-extractor')));
      });
      expect(find(issues, 'duplicate_step_id').path).toEqual(['steps', 1, 'id']);
      expect(find(issues, 'duplicate_agent').path).toEqual(['agents', 2]);
    });

    it('reports an unknown agent, tool, SOP and rule', () => {
      const issues = issuesOf((spec) => {
        stepOf(spec, 'extract').agent = 'nobody@1';
        stepOf(spec, 'booking').tool = 'tms___noSuchTool';
        agentOf(spec, 'discrepancy-investigator').sop = 'sops/missing.md';
        agentOf(spec, 'discrepancy-investigator').tools = ['tms___alsoMissing'];
        stepOf(spec, 'validate').rules = ['ont:WeightToleranceRule', 'ont:NoSuchRule'];
      });
      expect(find(issues, 'unknown_agent').path).toEqual(['steps', 0, 'agent']);
      expect(issues.filter((issue) => issue.code === 'unknown_tool').map((issue) => issue.path)).toEqual([
        ['agents', 1, 'tools', 0],
        ['steps', 1, 'tool'],
      ]);
      expect(find(issues, 'missing_sop').path).toEqual(['agents', 1, 'sop']);
      expect(find(issues, 'unknown_rule').path).toEqual(['steps', 2, 'rules', 1]);
      expect(codes(issues, 'warning')).toContain('unused_agent');
    });

    it('reports a "when" on an unknown step, an unknown port, a later step and a foreach step', () => {
      expect(
        find(
          issuesOf((spec) => {
            stepOf(spec, 'investigate').when = 'nowhere.discrepancy';
          }),
          'unknown_step',
        ).path,
      ).toEqual(['steps', 3, 'when']);

      const unknownPort = find(
        issuesOf((spec) => {
          stepOf(spec, 'investigate').when = 'validate.dirty';
        }),
        'unknown_port',
      );
      expect(unknownPort.message).toContain('clean, discrepancy');

      expect(
        codes(
          issuesOf((spec) => {
            stepOf(spec, 'notify-team').when = 'notify-customer.done';
          }),
        ),
      ).toContain('forward_reference');

      expect(
        codes(
          issuesOf((spec) => {
            stepOf(spec, 'notify-team').when = 'post-fees.done';
          }),
        ),
      ).toContain('port_of_foreach_step');

      // An agent or tool step has no port a later step could select on.
      expect(
        codes(
          issuesOf((spec) => {
            stepOf(spec, 'validate').when = 'booking.done';
          }),
        ),
      ).toContain('unknown_port');
    });

    it('reports a cycle between steps once per member', () => {
      const issues = issuesOf((spec) => {
        stepOf(spec, 'extract').input = { hint: '{{steps.booking.hint}}' };
      });
      expect(issues.filter((issue) => issue.code === 'dependency_cycle').map((issue) => issue.path)).toEqual([
        ['steps', 0],
        ['steps', 1],
      ]);
      // The cycle is the finding; the same edge is not reported again as a forward reference.
      expect(codes(issues)).not.toContain('forward_reference');
    });

    it('reports a step that reads its own output, except in its compensation', () => {
      const issues = issuesOf((spec) => {
        stepOf(spec, 'booking').input = { reference: '{{steps.booking.reference}}' };
      });
      expect(codes(issues)).toContain('self_reference');
    });

    it('reports steps that can never run', () => {
      const viaPort = issuesOf((spec) => {
        // Only the correction-limit rule leaves through "approvalRequired", and it is not listed.
        stepOf(spec, 'validate').ports = ['clean', 'discrepancy', 'approvalRequired'];
        stepOf(spec, 'investigate').when = 'validate.approvalRequired';
      });
      expect(find(viaPort, 'unreachable_step').path).toEqual(['steps', 3]);
      expect(codes(viaPort, 'warning')).toContain('port_never_produced');

      const transitive = issuesOf((spec) => {
        stepOf(spec, 'validate').ports = ['clean', 'discrepancy', 'approvalRequired'];
        spec.steps.splice(
          3,
          0,
          {
            id: 'second-check',
            kind: 'rule',
            when: 'validate.approvalRequired',
            rules: ['ont:WeightCorrectionLimitRule'],
            ports: ['withinLimit', 'approvalRequired'],
            input: { declared: '{{steps.booking.containers}}', compared: '{{steps.extract.containers}}' },
          },
          {
            id: 'after-second',
            kind: 'agent',
            when: 'second-check.withinLimit',
            agent: 'manifest-extractor@1',
          },
        );
      });
      expect(
        transitive.filter((issue) => issue.code === 'unreachable_step').map((issue) => issue.path),
      ).toEqual([
        ['steps', 3],
        ['steps', 4],
      ]);
    });
  });

  describe('expressions', () => {
    it('reports a syntax fault, an unknown root and an unknown function with the place in the spec', () => {
      const issues = issuesOf((spec) => {
        stepOf(spec, 'booking').input = { reference: '{{steps.extract.}}' };
        stepOf(spec, 'investigate').input = {
          reference: '{{secrets.token}}',
          count: '{{shout(steps.extract)}}',
        };
      });
      expect(find(issues, 'expression_syntax').path).toEqual(['steps', 1, 'input', 'reference']);
      expect(find(issues, 'expression_unknown_root').path).toEqual(['steps', 3, 'input', 'reference']);
      expect(find(issues, 'expression_unknown_function').path).toEqual(['steps', 3, 'input', 'count']);
    });

    it('reports a path to a step that does not exist or runs later', () => {
      expect(
        find(
          issuesOf((spec) => {
            stepOf(spec, 'booking').input = { reference: '{{steps.extraction.shipmentRef}}' };
          }),
          'unknown_step_reference',
        ).path,
      ).toEqual(['steps', 1, 'input', 'reference']);
      expect(
        codes(
          issuesOf((spec) => {
            stepOf(spec, 'notify-team').input = {
              channel: 'ocean-import',
              text: 'Mail {{steps.notify-customer.messageId}} was sent',
            };
          }),
        ),
      ).toContain('forward_reference');
    });

    it('reports an output a step does not have', () => {
      const closed = find(
        issuesOf((spec) => {
          stepOf(spec, 'booking').input = { reference: '{{steps.extract.shipmentReference}}' };
        }),
        'unknown_output',
      );
      expect(closed.severity).toBe('error');
      expect(closed.message).toContain('shipmentRef, containers');

      const ruleOutput = issuesOf((spec) => {
        stepOf(spec, 'correct-weight').foreach = '{{steps.validate.heavyContainers}}';
      });
      expect(find(ruleOutput, 'unknown_output').path).toEqual(['steps', 4, 'foreach']);
    });

    it('reports "item" outside a foreach and "result" outside a compensation', () => {
      const issues = issuesOf((spec) => {
        stepOf(spec, 'booking').input = { reference: '{{item.reference}}' };
        stepOf(spec, 'notify-team').input = { channel: 'ocean-import', text: 'Charge {{result.chargeId}}' };
        // The foreach expression itself is resolved before there is an item.
        stepOf(spec, 'post-fees').foreach = '{{item.containers}}';
      });
      expect(
        issues.filter((issue) => issue.code === 'item_outside_foreach').map((issue) => issue.path),
      ).toEqual([
        ['steps', 1, 'input', 'reference'],
        ['steps', 5, 'foreach'],
      ]);
      expect(find(issues, 'result_outside_compensation').path).toEqual(['steps', 6, 'input', 'text']);
    });

    it('reports a read of a step that may have been skipped, unless a default covers it', () => {
      const unguarded = issuesOf((spec) => {
        delete stepOf(spec, 'notify-customer').when;
      });
      const issue = find(unguarded, 'reference_to_skipped_step');
      expect(issue.path).toEqual(['steps', 7, 'input', 'body']);
      expect(issue.message).toContain('validate.discrepancy');

      const covered = issuesOf((spec) => {
        const step = stepOf(spec, 'notify-customer');
        delete step.when;
        step.input = {
          to: '{{steps.booking.coordinatorEmail}}',
          subject: 'Manifest received',
          body: '{{default(steps.investigate.customerNote, "No discrepancy was found.")}}',
        };
      });
      expect(codes(covered)).toEqual([]);
    });

    it('reports a path into the list a foreach step leaves', () => {
      const issues = issuesOf((spec) => {
        stepOf(spec, 'notify-team').input = {
          channel: 'ocean-import',
          text: 'Charge {{steps.post-fees.chargeId}}',
        };
      });
      expect(codes(issues)).toContain('reference_into_foreach_output');
      const indexed = issuesOf((spec) => {
        stepOf(spec, 'notify-team').input = {
          channel: 'ocean-import',
          text: 'Charge {{steps.post-fees[0].chargeId}}',
        };
      });
      expect(codes(indexed)).toEqual([]);
    });
  });

  describe('writes', () => {
    it('requires an idempotency statement on every write, and that it matches the catalogue', () => {
      expect(
        find(
          issuesOf((spec) => {
            delete stepOf(spec, 'correct-weight').idempotency;
          }),
          'missing_idempotency',
        ).path,
      ).toEqual(['steps', 4]);
      expect(
        find(
          issuesOf((spec) => {
            stepOf(spec, 'post-fees').idempotency = { mode: 'lookup' };
          }),
          'idempotency_mode_mismatch',
        ).path,
      ).toEqual(['steps', 5, 'idempotency', 'mode']);
      const badKey = issuesOf((spec) => {
        stepOf(spec, 'post-fees').idempotency = {
          mode: 'native',
          key: ['reference', 'invoiceNo', 'idempotencyKey'],
        };
      });
      expect(
        badKey.filter((issue) => issue.code === 'idempotency_key_field_missing').map((issue) => issue.path),
      ).toEqual([
        ['steps', 5, 'idempotency', 'key', 1],
        ['steps', 5, 'idempotency', 'key', 2],
      ]);
    });

    it('requires a compensation statement on every write', () => {
      const issues = issuesOf((spec) => {
        delete stepOf(spec, 'notify-team').compensate;
      });
      expect(find(issues, 'no_compensation').path).toEqual(['steps', 6]);
    });

    it('requires a monetary step to say what happens on a denial', () => {
      const issues = issuesOf((spec) => {
        delete stepOf(spec, 'post-fees').onDeny;
      });
      expect(find(issues, 'monetary_without_on_deny').path).toEqual(['steps', 5]);
      // Any explicit statement will do, "fail" included.
      expect(
        codes(
          issuesOf((spec) => {
            stepOf(spec, 'post-fees').onDeny = { action: 'fail' };
          }),
        ),
      ).toEqual([]);
    });

    it('checks the compensating call like any other call', () => {
      const viaRead = issuesOf((spec) => {
        stepOf(spec, 'post-fees').compensate = { tool: 'tms___getShipment', input: { reference: 'x' } };
      });
      expect(find(viaRead, 'compensation_not_idempotent').path).toEqual(['steps', 5, 'compensate', 'tool']);
      const missingArgument = issuesOf((spec) => {
        stepOf(spec, 'post-fees').compensate = { tool: 'tms___voidCharge', input: { reason: 'x' } };
      });
      expect(find(missingArgument, 'tool_input_missing').path).toEqual(['steps', 5, 'compensate', 'input']);
      const unusual = issuesOf((spec) => {
        stepOf(spec, 'post-fees').compensate = {
          tool: 'tms___correctWeight',
          input: { reference: 'x', containerNo: 'y', declaredKg: 1, correctedKg: 2 },
        };
      });
      expect(codes(unusual, 'warning')).toContain('compensation_differs_from_catalogue');
    });

    it('states the risk as the catalogue has it', () => {
      expect(
        find(
          issuesOf((spec) => {
            stepOf(spec, 'post-fees').risk = 'low';
          }),
          'risk_mismatch',
        ).path,
      ).toEqual(['steps', 5, 'risk']);
      expect(
        codes(
          issuesOf((spec) => {
            delete stepOf(spec, 'post-fees').risk;
          }),
          'warning',
        ),
      ).toContain('risk_not_stated');
    });

    it('checks tool arguments against the tool schema', () => {
      const issues = issuesOf((spec) => {
        stepOf(spec, 'post-fees').input = {
          reference: '{{steps.extract.shipmentRef}}',
          containerNo: '{{item.containerNo}}',
          chargeType: 'SURCHARGE',
          currency: 'EUR',
          note: 'not an argument',
          idempotencyKey: 'chosen-by-the-author',
        };
      });
      expect(find(issues, 'tool_input_missing').message).toContain('amountMinor');
      expect(find(issues, 'tool_input_unknown').path).toEqual(['steps', 5, 'input', 'note']);
      expect(find(issues, 'tool_input_invalid').path).toEqual(['steps', 5, 'input', 'chargeType']);
      expect(find(issues, 'key_argument_overwritten').severity).toBe('warning');
    });

    it('accepts a field the tool does not take only as a business key field of a write', () => {
      const generation = (step: Record<string, unknown>) => {
        step.input = { ...(step.input as object), priorVoidedCharges: '{{item.priorVoidedCharges}}' };
      };
      // A key-only field: it feeds the key and is never sent (prepareToolCall leaves it out).
      const keyed = issuesOf((spec) => {
        const post = stepOf(spec, 'post-fees');
        generation(post);
        post.idempotency = {
          mode: 'native',
          key: ['reference', 'containerNo', 'chargeType', 'priorVoidedCharges'],
        };
      });
      expect(codes(keyed)).toEqual([]);
      // Not named in the key, it is an argument the tool does not have.
      const unkeyed = issuesOf((spec) => generation(stepOf(spec, 'post-fees')));
      expect(find(unkeyed, 'tool_input_unknown').path).toEqual(['steps', 5, 'input', 'priorVoidedCharges']);
      // A read has no key, so a key on it makes no field key-only.
      const onRead = issuesOf((spec) => {
        const booking = stepOf(spec, 'booking');
        booking.input = { reference: '{{steps.extract.shipmentRef}}', priorVoidedCharges: 0 };
        booking.idempotency = { mode: 'none', key: ['reference', 'priorVoidedCharges'] };
      });
      expect(find(onRead, 'tool_input_unknown').path).toEqual(['steps', 1, 'input', 'priorVoidedCharges']);
    });

    it('warns when an irreversible write runs before a reversible one', () => {
      const issues = issuesOf((spec) => {
        const [notify] = spec.steps.splice(6, 1);
        if (notify === undefined) throw new Error('no step');
        spec.steps.splice(4, 0, notify);
      });
      const warning = find(issues, 'irreversible_before_reversible');
      expect(warning.severity).toBe('warning');
      expect(warning.path).toEqual(['steps', 4, 'compensate']);
      expect(codes(issues)).toEqual([]);
    });
  });

  describe('rules', () => {
    it('requires every rule to be an approved rule of the pinned ontology version with usable parameters', () => {
      const pack = clone(contextPack);
      const tolerance = pack.elements.find((element) => element.iri === 'ont:WeightToleranceRule');
      const fee = pack.elements.find((element) => element.iri === 'ont:ReweighFeeRule');
      if (tolerance?.kind !== 'rule' || fee?.kind !== 'rule') throw new Error('fixture');
      tolerance.review.state = 'proposed';
      fee.parameters = {
        thresholdPct: 5,
        feeAmountMinor: 180.5,
        feeCurrency: 'EUR',
        feeChargeType: 'REWEIGH_FEE',
      };
      const issues = issuesOf(() => undefined, { contextPack: pack });
      expect(find(issues, 'rule_not_in_ontology').path).toEqual(['steps', 2, 'rules', 0]);
      const parameters = find(issues, 'rule_parameters_invalid');
      expect(parameters.path).toEqual(['steps', 2, 'rules', 2]);
      expect(parameters.message).toContain('feeAmountMinor');
    });

    it('reports a context pack built from another ontology version', () => {
      const issues = issuesOf(() => undefined, {
        contextPack: { ...contextPack, ontologyVersion: 'hf-ontology@11' },
      });
      expect(find(issues, 'ontology_mismatch').path).toEqual(['ontology']);
    });

    it('requires the ports the rules can leave through, and the input the rules read', () => {
      const issues = issuesOf((spec) => {
        const validate = stepOf(spec, 'validate');
        validate.ports = ['clean'];
        validate.input = { compared: '{{steps.extract.containers}}' };
        for (const step of spec.steps) if (step.when === 'validate.discrepancy') delete step.when;
        for (const id of ['investigate', 'correct-weight', 'post-fees', 'notify-team', 'notify-customer']) {
          spec.steps.splice(spec.steps.indexOf(stepOf(spec, id)), 1);
        }
        spec.agents.splice(1, 1);
      });
      expect(find(issues, 'rule_port_not_declared').message).toContain('discrepancy');
      expect(issues.filter((issue) => issue.code === 'rule_input_missing')).toHaveLength(2);
    });

    it('reports two rules that write the same output, a rule listed twice and a port declared twice', () => {
      const issues = issuesOf((spec) => {
        const validate = stepOf(spec, 'validate');
        validate.rules = ['ont:WeightToleranceRule', 'ont:WeightToleranceRule'];
        validate.ports = ['clean', 'discrepancy', 'clean'];
      });
      expect(codes(issues)).toEqual(expect.arrayContaining(['duplicate_rule', 'duplicate_port']));
    });
  });

  describe('budget, deadline and time-outs', () => {
    it('reports durations that cannot be used', () => {
      const issues = issuesOf((spec) => {
        spec.budget.deadline = 'P2Y';
        stepOf(spec, 'extract').timeout = 'PT0S';
        stepOf(spec, 'booking').timeout = 'PT20M';
      });
      expect(issues.filter((issue) => issue.code === 'invalid_duration').map((issue) => issue.path)).toEqual([
        ['budget', 'deadline'],
        ['steps', 0, 'timeout'],
      ]);
      expect(find(issues, 'timeout_too_long').path).toEqual(['steps', 1, 'timeout']);
    });

    it('takes a step of up to the executor function’s time-out less the report margin, and none longer', () => {
      // An agent session at its default fits exactly; one second more would be stopped by Lambda before the
      // task could report its own time-out (D-040).
      const withTimeout = (timeout: string) =>
        issuesOf((spec) => {
          stepOf(spec, 'investigate').timeout = timeout;
        });
      expect(MAX_STEP_TIMEOUT_SECONDS + TASK_REPORT_MARGIN_SECONDS).toBe(EXECUTOR_FUNCTION_TIMEOUT_SECONDS);
      expect(codes(withTimeout('PT300S'))).toEqual([]);
      const tooLong = find(withTimeout('PT301S'), 'timeout_too_long');
      expect(tooLong.path).toEqual(['steps', 3, 'timeout']);
      expect(tooLong.message).toBe('One attempt of a step lasts at most 300 seconds.');
    });

    it('reports a deadline beyond one year and a time-out beyond the deadline', () => {
      expect(
        codes(
          issuesOf((spec) => {
            spec.budget.deadline = 'P400D';
          }),
        ),
      ).toContain('deadline_too_long');
      expect(
        codes(
          issuesOf((spec) => {
            spec.budget.deadline = 'PT30S';
          }),
        ),
      ).toContain('timeout_exceeds_deadline');
    });

    it('warns when an approval outlasts the deadline or escalates to its own role', () => {
      const issues = issuesOf((spec) => {
        spec.budget.deadline = 'PT6H';
        stepOf(spec, 'post-fees').onDeny = {
          action: 'approval',
          role: 'ops-approver',
          expires: 'PT4H',
          escalateTo: 'ops-approver',
        };
      });
      expect(codes(issues, 'warning')).toEqual(
        expect.arrayContaining(['approval_outlives_deadline', 'escalation_same_role']),
      );
    });

    it('compares the budget with the dearest agent step when prices are given', () => {
      const prices: PriceTable = {
        toolCallMicroUsd: 0,
        models: {
          'model-small': { inputPerMillionTokens: 1_000_000, outputPerMillionTokens: 5_000_000 },
          'model-large': { inputPerMillionTokens: 3_000_000, outputPerMillionTokens: 15_000_000 },
        },
      };
      const cheap = issuesOf(
        (spec) => {
          spec.budget.maxCostUsdCents = 50;
        },
        { prices, models },
      );
      // 60000 tokens at 15 USD per million are 90 cents, above a budget of 50.
      expect(find(cheap, 'budget_below_worst_case').severity).toBe('warning');
      expect(
        codes(
          issuesOf(() => undefined, { prices, models }),
          'warning',
        ),
      ).toEqual([]);
      const unpriced = issuesOf(() => undefined, { prices: { toolCallMicroUsd: 0, models: {} }, models });
      expect(codes(unpriced, 'warning')).toContain('budget_not_checked');
    });

    it('requires an evaluation suite', () => {
      expect(
        find(
          issuesOf((spec) => {
            delete spec.evaluation;
          }),
          'missing_evaluation',
        ).path,
      ).toEqual(['evaluation']);
    });
  });

  describe('agents and approvals', () => {
    it('reports an output schema the host cannot enforce, and inconsistent limits', () => {
      const issues = issuesOf((spec) => {
        agentOf(spec, 'manifest-extractor').outputSchema = {
          type: 'object',
          properties: { shipmentRef: { type: 'string', unevaluatedProperties: false } },
          dependentRequired: {},
        };
        agentOf(spec, 'discrepancy-investigator').limits = {
          maxTurns: 12,
          maxTokens: 60000,
          maxToolCalls: 0,
        };
      });
      expect(issues.filter((issue) => issue.code === 'output_schema_unsupported')).toHaveLength(2);
      expect(find(issues, 'agent_limits_inconsistent').severity).toBe('error');
    });

    it('refuses an approval step with a foreach and warns about one nobody consults', () => {
      const issues = issuesOf((spec) => {
        spec.steps.push({
          id: 'final-gate',
          kind: 'approval',
          foreach: '{{steps.validate.feeContainers}}',
          approval: { role: 'ops-approver', expires: 'PT1H' },
          timeout: 'PT5M',
        });
      });
      expect(find(issues, 'approval_in_foreach').path).toEqual(['steps', 8, 'foreach']);
      expect(codes(issues, 'warning')).toEqual(
        expect.arrayContaining(['approval_not_consulted', 'timeout_ignored']),
      );
    });

    it('refuses more steps than a run may have', () => {
      const issues = issuesOf((spec) => {
        for (let index = 0; index < 200; index += 1) {
          spec.steps.push({
            id: `read-${index}`,
            kind: 'tool',
            tool: 'tms___getShipment',
            input: { reference: 'x' },
          });
        }
      });
      expect(find(issues, 'too_many_steps').path).toEqual(['steps']);
    });
  });
});
