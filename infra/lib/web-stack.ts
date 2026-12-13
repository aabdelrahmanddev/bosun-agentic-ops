import { resourcePrefix } from '@bosun/contracts';
import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import type * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { webBucketName } from './names.ts';
import { acknowledge, privateBucket, type StageProps } from './shared.ts';

export interface WebStackProps extends StackProps, StageProps {
  /** The cell's internal load balancer. CloudFront reaches it through a VPC origin. */
  readonly loadBalancer: elbv2.IApplicationLoadBalancer;
  /** Host name of the users' hosted sign-in domain, which the browser is redirected to. */
  readonly userPoolDomainName: string;
}

/** Paths the distribution sends to the control plane: the API and the public trigger endpoint (`WEBHOOK.path`). */
export const API_PATH_PATTERNS = ['/api/*', '/hooks/*'] as const;

/**
 * The web app: a private bucket behind CloudFront. The distribution is also the only public entrance of the
 * control plane, whose load balancer has no public address.
 */
export class WebStack extends Stack {
  readonly distribution: cloudfront.Distribution;
  readonly bucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: WebStackProps) {
    super(scope, id, props);
    const { config, settings } = props;
    const stage = config.stage;
    const prefix = resourcePrefix(stage);

    // Its own log bucket, not the cell's: a bucket of another stack that logs for this one would make the
    // two stacks depend on each other.
    const logBucket = privateBucket(
      this,
      'LogBucket',
      {
        bucketName: `${prefix}-web-logs-${this.account}-${this.region}`,
        // CloudFront standard logging delivers with an ACL.
        objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_PREFERRED,
        lifecycleRules: [{ id: 'ExpireLogs', expiration: Duration.days(settings.logRetentionDays) }],
      },
      settings,
    );

    this.bucket = privateBucket(
      this,
      'WebBucket',
      {
        bucketName: webBucketName(stage, this.account, this.region),
        serverAccessLogsBucket: logBucket,
        serverAccessLogsPrefix: 'web-bucket/',
      },
      settings,
    );

    const cognitoIdp = `https://cognito-idp.${this.region}.amazonaws.com`;
    const hostedSignIn = `https://${props.userPoolDomainName}`;
    const securityHeaders = new cloudfront.ResponseHeadersPolicy(this, 'SecurityHeaders', {
      responseHeadersPolicyName: `${prefix}-web-security-headers`,
      comment: 'Security headers for the web app and the API.',
      securityHeadersBehavior: {
        strictTransportSecurity: {
          accessControlMaxAge: Duration.days(365),
          includeSubdomains: true,
          override: true,
        },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: true,
        },
        contentSecurityPolicy: {
          // Scripts, fonts and images come from this origin only (the font is self-hosted, D-017).
          // `style-src` allows inline styles because React sets element styles for the two SVG views.
          // The browser talks to the API on this origin and to Cognito for the token exchange.
          contentSecurityPolicy: [
            "default-src 'self'",
            "script-src 'self'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data:",
            "font-src 'self'",
            `connect-src 'self' ${cognitoIdp} ${hostedSignIn}`,
            `form-action 'self' ${hostedSignIn}`,
            "frame-ancestors 'none'",
            "base-uri 'self'",
            "object-src 'none'",
          ].join('; '),
          override: true,
        },
      },
      customHeadersBehavior: {
        customHeaders: [
          { header: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()', override: true },
        ],
      },
    });

    // The client-side router owns every path that is not a file. A distribution-wide error response would
    // also turn a 404 of the API into the app's index page, so the rewrite is a function on the app's
    // behaviour only. `/architecture/` is a static page with its own index document.
    const spaRewrite = new cloudfront.Function(this, 'SpaRewrite', {
      functionName: `${prefix}-web-spa-rewrite`,
      comment: 'Serves index.html for application routes.',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(
        [
          'function handler(event) {',
          '  var request = event.request;',
          '  var uri = request.uri;',
          "  if (uri === '/architecture' || uri === '/architecture/') {",
          "    request.uri = '/architecture/index.html';",
          "  } else if (uri.lastIndexOf('.') <= uri.lastIndexOf('/')) {",
          "    request.uri = '/index.html';",
          '  }',
          '  return request;',
          '}',
        ].join('\n'),
      ),
    });

    const apiOrigin = origins.VpcOrigin.withApplicationLoadBalancer(props.loadBalancer, {
      vpcOriginName: `${prefix}-control-plane`,
      // The load balancer has no certificate (no domain name of our own). The connection runs inside the
      // AWS network between CloudFront's interfaces in the VPC and the load balancer.
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
      httpPort: 80,
      // The longest the distribution waits for a response without a quota increase. Event streams send a
      // comment line more often than this.
      readTimeout: Duration.seconds(60),
    });
    const apiBehavior: cloudfront.BehaviorOptions = {
      origin: apiOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      // Authorization, signature headers, query strings: everything but Host, which must be the origin's.
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      responseHeadersPolicy: securityHeaders,
      compress: true,
    };

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: `Bosun ${stage} web app and API`,
      defaultRootObject: 'index.html',
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      enableLogging: true,
      logBucket,
      logFilePrefix: 'cloudfront/',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: securityHeaders,
        compress: true,
        functionAssociations: [
          { function: spaRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
        ],
      },
      additionalBehaviors: Object.fromEntries(API_PATH_PATTERNS.map((pattern) => [pattern, apiBehavior])),
    });

    acknowledge(
      this.distribution,
      'AwsSolutions-CFR1',
      'The product has no country it must not serve; a geo restriction would be a rule without a requirement.',
    );
    acknowledge(
      this.distribution,
      'AwsSolutions-CFR2',
      'AWS WAF costs about $5 a month per web ACL plus $1 per rule before traffic, 6 % or more of the $100 budget of this stage. The API authenticates every request and rate-limits per client; a production stage adds a web ACL.',
    );
    acknowledge(
      this.distribution,
      'AwsSolutions-CFR4',
      'The distribution uses the default cloudfront.net certificate because the stage has no domain name of its own, and CloudFront fixes the security policy of that certificate at TLSv1; it cannot be raised without a custom certificate. A stage with a domain sets TLSv1.2_2021.',
    );

    new CfnOutput(this, 'WebBucketName', { value: this.bucket.bucketName });
    new CfnOutput(this, 'DistributionId', { value: this.distribution.distributionId });
    new CfnOutput(this, 'DistributionDomainName', { value: this.distribution.distributionDomainName });
    new CfnOutput(this, 'WebOrigin', { value: `https://${this.distribution.distributionDomainName}` });
  }
}
