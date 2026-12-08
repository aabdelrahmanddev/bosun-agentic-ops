# ADR-0021: AWS runtime: ECS Fargate + Aurora Serverless v2 + CloudFront, defined in CDK

- **Status:** Accepted (2026-12-07)
- **Horizon:** Long-term: custom domains, WAF, multi-account (AWS Organizations) per environment and silo tenant, cells.

## Context
Need a production-shaped deployment that a small team can operate.

## Decision
One CDK stack per cell/stage: VPC (public/app/isolated subnets, 2 AZ), Aurora Serverless v2 (KMS, force_ssl), ECS
Fargate ARM64 API + worker + ops task, ALB restricted by a CloudFront origin secret, CloudFront + S3 SPA with security
headers, Cognito, Secrets Manager, KMS, CloudWatch alarms. Assertion tests check security properties.

## Alternatives considered
EKS (operational load); Lambda + API Gateway (worker model doesn't fit); Terraform (CDK keeps infra in TypeScript).

## Consequences
+ Reproducible, reviewable infrastructure; same stack for silo tenants.
− ALB↔CloudFront over HTTP inside AWS until a custom domain + ACM certificate on the ALB is configured.

## Requirements
- managed, AWS-native, low operations
- EU hosting

## Risks
- Aurora cost floor for small cells
- Fargate scaling latency for bursts

## Reconsider when
- steady high load favours reserved or EC2 capacity
- the organization standardises on Kubernetes
