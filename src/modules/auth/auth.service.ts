import crypto from "crypto";
import { compare, hash } from "bcryptjs";
import { OAuth2Client } from "google-auth-library";
import { prisma } from "../../infrastructure/db/prisma.js";
import { signAccessToken, verifyAccessToken } from "../../shared/utils/jwt.js";
import { HttpError } from "../../shared/errors/http-error.js";
import { generateOtpCode, hashOtpCode, otpExpiry, safeEqualHash } from "../../shared/utils/otp.js";
import { sendOtpEmail } from "../../infrastructure/mailer/mailer.js";
import { generateUniqueReferralCode, resolveReferrerId } from "../../shared/domain/referrals.js";
import { checkAndAwardBadges } from "../../shared/domain/badges.js";

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

function hashProofToken(value: string) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

const MAX_OTP_ATTEMPTS = 5;

// Atomically reserve one verification attempt. Concurrent requests can't all
// slip past a read-then-check, because the increment only applies while
// attempts is still below the cap.
async function consumeOtpAttempt(challengeId: string) {
  const { count } = await prisma.otpChallenge.updateMany({
    where: { id: challengeId, attempts: { lt: MAX_OTP_ATTEMPTS } },
    data: { attempts: { increment: 1 } }
  });
  if (count === 0) throw new HttpError(429, "Too many attempts. Request new OTP.");
}

export async function healthCheck() {
  await prisma.$queryRaw`SELECT 1`;
}

export async function signupRequestOtp(input: { name: string; email: string; password: string }) {
  const email = input.email.toLowerCase().trim();
  const code = generateOtpCode();

  const exists = await prisma.user.findUnique({ where: { email } });
  if (exists) throw new HttpError(400, "Email already in use");

  await prisma.otpChallenge.updateMany({ where: { email, purpose: "SIGNUP", consumedAt: null }, data: { consumedAt: new Date() } });
  await prisma.otpChallenge.create({
    data: {
      email,
      purpose: "SIGNUP",
      codeHash: hashOtpCode(code),
      expiresAt: otpExpiry(10),
      name: input.name,
      passwordHash: await hash(input.password, 10)
    }
  });

  const emailResult = await sendOtpEmail({ to: email, code, purpose: "SIGNUP" });
  const response: Record<string, unknown> = { success: true, emailSent: emailResult.sent, message: emailResult.reason ?? null };
  if (!emailResult.sent && process.env.NODE_ENV === "development") response.devOtp = code;
  return response;
}

export async function signupVerifyOtp(input: { email: string; otp: string; referralCode?: string }) {
  const email = input.email.toLowerCase().trim();

  const challenge = await prisma.otpChallenge.findFirst({
    where: { email, purpose: "SIGNUP", consumedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" }
  });

  if (!challenge) throw new HttpError(400, "OTP expired or invalid");
  await consumeOtpAttempt(challenge.id);

  const valid = safeEqualHash(challenge.codeHash, hashOtpCode(input.otp));
  if (!valid) throw new HttpError(400, "Incorrect OTP");

  if (!challenge.passwordHash) throw new HttpError(400, "Signup challenge incomplete");

  const existingUser = await prisma.user.findUnique({ where: { email } });
  if (existingUser) throw new HttpError(400, "Email already in use");

  const [referralCode, referredById] = await Promise.all([
    generateUniqueReferralCode(),
    resolveReferrerId(input.referralCode)
  ]);

  const user =
    (await prisma.user.create({
      data: {
        name: challenge.name ?? null,
        email,
        passwordHash: challenge.passwordHash,
        referralCode,
        referredById
      }
    })) ?? null;

  await prisma.otpChallenge.update({ where: { id: challenge.id }, data: { consumedAt: new Date() } });

  // The new user isn't the one who'll next hit an endpoint that would
  // otherwise lazily re-check badges — the referrer is, and they have no
  // reason to visit anything right now. Check their referral badges here,
  // at the one moment this specific event can be observed at all. Not
  // awaited into the response — a referrer's badge check failing shouldn't
  // block the new user's own signup.
  if (referredById) {
    checkAndAwardBadges(referredById).catch((err: unknown) => console.error("[signup] referral badge check failed:", err));
  }

  const otpProof = crypto.randomBytes(24).toString("hex");
  await prisma.verificationToken.create({
    data: {
      identifier: `otp-login:${email}`,
      token: hashProofToken(otpProof),
      expires: new Date(Date.now() + 5 * 60 * 1000)
    }
  });

  return { success: true, otpProof, userId: user?.id };
}

export async function loginRequestOtp(input: { email: string; password: string }) {
  const email = input.email.toLowerCase().trim();
  const code = generateOtpCode();

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user?.passwordHash) throw new HttpError(401, "Invalid credentials");

  const validPassword = await compare(input.password, user.passwordHash);
  if (!validPassword) throw new HttpError(401, "Invalid credentials");

  await prisma.otpChallenge.updateMany({ where: { email, purpose: "LOGIN", consumedAt: null }, data: { consumedAt: new Date() } });
  await prisma.otpChallenge.create({ data: { email, purpose: "LOGIN", codeHash: hashOtpCode(code), expiresAt: otpExpiry(10) } });

  const emailResult = await sendOtpEmail({ to: email, code, purpose: "LOGIN" });
  const response: Record<string, unknown> = { success: true, emailSent: emailResult.sent, message: emailResult.reason ?? null };
  if (!emailResult.sent && process.env.NODE_ENV === "development") response.devOtp = code;
  return response;
}

export async function loginVerifyOtp(input: { email: string; otp: string }) {
  const email = input.email.toLowerCase().trim();

  const challenge = await prisma.otpChallenge.findFirst({
    where: { email, purpose: "LOGIN", consumedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" }
  });

  if (!challenge) throw new HttpError(400, "OTP expired or invalid");
  await consumeOtpAttempt(challenge.id);

  const valid = safeEqualHash(challenge.codeHash, hashOtpCode(input.otp));
  if (!valid) throw new HttpError(400, "Incorrect OTP");

  await prisma.otpChallenge.update({ where: { id: challenge.id }, data: { consumedAt: new Date() } });

  const otpProof = crypto.randomBytes(24).toString("hex");
  await prisma.verificationToken.create({
    data: {
      identifier: `otp-login:${email}`,
      token: hashProofToken(otpProof),
      expires: new Date(Date.now() + 5 * 60 * 1000)
    }
  });

  return { success: true, otpProof };
}

export async function forgotRequestOtp(input: { email: string }) {
  const email = input.email.toLowerCase().trim();
  const code = generateOtpCode();

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) return { success: true, emailSent: false, message: "If that account exists, a code has been sent" };

  await prisma.otpChallenge.updateMany({ where: { email, purpose: "RESET", consumedAt: null }, data: { consumedAt: new Date() } });
  await prisma.otpChallenge.create({ data: { email, purpose: "RESET", codeHash: hashOtpCode(code), expiresAt: otpExpiry(10) } });

  const emailResult = await sendOtpEmail({ to: email, code, purpose: "RESET" });
  const response: Record<string, unknown> = { success: true, emailSent: emailResult.sent, message: emailResult.reason ?? null };
  if (!emailResult.sent && process.env.NODE_ENV === "development") response.devOtp = code;
  return response;
}

export async function forgotReset(input: { email: string; otp: string; password: string }) {
  const email = input.email.toLowerCase().trim();

  const challenge = await prisma.otpChallenge.findFirst({
    where: { email, purpose: "RESET", consumedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" }
  });

  if (!challenge) throw new HttpError(400, "OTP expired or invalid");
  await consumeOtpAttempt(challenge.id);

  const valid = safeEqualHash(challenge.codeHash, hashOtpCode(input.otp));
  if (!valid) throw new HttpError(400, "Incorrect OTP");

  const passwordHash = await hash(input.password, 10);
  await prisma.user.update({ where: { email }, data: { passwordHash } });
  await prisma.otpChallenge.update({ where: { id: challenge.id }, data: { consumedAt: new Date() } });

  return { success: true };
}

export async function credentialsAuthorize(input: { email: string; password: string }) {
  const email = input.email.toLowerCase().trim();

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user?.passwordHash) throw new HttpError(401, "Invalid credentials");

  const validPassword = await compare(input.password, user.passwordHash);
  if (!validPassword) throw new HttpError(401, "Invalid credentials");

  return {
    id: user.id,
    email: user.email,
    name: user.name,
    image: user.image,
    goal: user.goal,
    onboardingDone: user.onboardingDone,
    goalLocked: user.goalLocked,
    role: user.role
  };
}

export async function loginPassword(input: { email: string; password: string }) {
  const email = input.email.toLowerCase().trim();

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user?.passwordHash) throw new HttpError(401, "Invalid credentials");

  const ok = await compare(input.password, user.passwordHash);
  if (!ok) throw new HttpError(401, "Invalid credentials");

  const token = signAccessToken(user.id, user.role);
  return {
    success: true,
    message: "Login successful",
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      image: user.image,
      goal: user.goal,
      onboardingDone: user.onboardingDone,
      goalLocked: user.goalLocked,
      role: user.role
    }
  };
}

export async function refreshToken(input: { token: string }) {
  let payload: { sub: string; role?: string };
  try {
    payload = verifyAccessToken(input.token);
  } catch {
    throw new HttpError(401, "Invalid or expired token");
  }

  const user = await prisma.user.findUnique({
    where: { id: payload.sub },
    select: { id: true, email: true, name: true, image: true, goal: true, onboardingDone: true, goalLocked: true, role: true }
  });
  if (!user) throw new HttpError(401, "User not found");

  const newToken = signAccessToken(user.id, user.role);
  return {
    success: true,
    token: newToken,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      image: user.image,
      goal: user.goal,
      onboardingDone: user.onboardingDone,
      goalLocked: user.goalLocked,
      role: user.role
    }
  };
}

export async function loginGoogle(input: { idToken: string }) {
  const googleClientId = process.env.GOOGLE_CLIENT_ID;
  if (!googleClientId) throw new HttpError(503, "Google sign-in is not configured");

  const ticket = await googleClient.verifyIdToken({
    idToken: input.idToken,
    audience: googleClientId
  });

  const g = ticket.getPayload();
  if (g?.email_verified !== true) throw new HttpError(401, "Google account email is not verified");
  const email = g?.email?.toLowerCase().trim() ?? null;
  if (!email) throw new HttpError(400, "Google account has no email");

  const name = g?.name ?? null;
  const image = g?.picture ?? null;

  const user =
    (await prisma.user.findUnique({ where: { email } })) ??
    (await prisma.user.create({
      data: {
        email,
        name,
        image,
        emailVerified: new Date(),
        referralCode: await generateUniqueReferralCode()
      }
    }));

  const token = signAccessToken(user.id, user.role);
  return {
    success: true,
    message: "Google login successful",
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      image: user.image,
      goal: user.goal,
      onboardingDone: user.onboardingDone,
      goalLocked: user.goalLocked,
      role: user.role
    }
  };
}

