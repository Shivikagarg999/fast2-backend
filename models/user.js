const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true },
    email: {
      type: String,
      unique: true,
      sparse: true,
      lowercase: true,
    },
    phone: {
      type: String,
      unique: true,
      sparse: true,
    },
    firebaseUid: {
      type: String,
      unique: true,
      sparse: true,
    },
    password: { type: String },
    avatar: {
      type: String,
      default: "https://www.gravatar.com/avatar/?d=mp",
    },
    address: [{ type: String }],
    isVerified: { type: Boolean, default: false },
    role: { type: String, enum: ["user", "admin"], default: "user" },

    otp: { type: String },
    otpExpires: { type: Date },

    resetPasswordToken: { type: String },
    resetPasswordExpires: { type: Date },

    fcmToken: { type: String },

    wallet: {
      type: Number,
      default: 0,
    },

    referralCode: {
      type: String,
      unique: true,
      sparse: true,
    },
    referredBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    },
    referralCount: {
      type: Number,
      default: 0
    },
    // Prevents re-sending the win-back campaign to the same inactive
    // customer every day while they stay inactive.
    lastWinbackSentAt: {
      type: Date,
      default: null
    },
    // Per-rule timestamps to enforce cooldownDays for automated order nudges.
    promoNudgeSentAt: {
      free_delivery: { type: Date, default: null },
      wallet_balance: { type: Date, default: null },
      coupon_offer: { type: Date, default: null }
    }
  },
  { timestamps: true }
);

module.exports = mongoose.model("User", userSchema);
