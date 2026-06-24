export const requireAuth = (req, res, next) => {
  if (!req.session?.user) {
    return res.status(401).json({
      success: false,
      message: "Authentication required.",
      data: null
    });
  }
  next();
};

export const requireGuest = (req, res, next) => {
  if (req.session?.user) {
    return res.status(400).json({
      success: false,
      message: "You are already logged in.",
      data: req.session.user
    });
  }
  next();
};
